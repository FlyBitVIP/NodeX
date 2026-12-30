// Package rulescript 为本地分流脚本提供一次性 QuickJS 上下文。脚本无法取得 Nodex 内核对象。
package rulescript

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"unicode/utf8"

	qjs "github.com/aperturerobotics/go-quickjs-wasi-reactor"
	"github.com/metacubex/wazero"
	"github.com/metacubex/wazero/api"
)

const (
	heapLimit   = 16 << 20
	stackLimit  = 48 << 10
	outputLimit = 2 << 20
)

type interpreter struct {
	runtime wazero.Runtime
	module  wazero.CompiledModule
}

type wasmCall func(string, ...uint64) (uint64, error)

// 只共用可信的解释器字节码；每次运行有独立线性内存和 JS 堆，结束时整体释放。
var loadInterpreter = sync.OnceValues(func() (*interpreter, error) {
	ctx := context.Background()
	r := wazero.NewRuntimeWithConfig(ctx, wazero.NewRuntimeConfigInterpreter().
		WithMemoryLimitPages(512).WithCloseOnContextDone(true))
	module, err := r.CompileModule(ctx, qjs.QuickJSWASM)
	if err == nil {
		err = installStubs(ctx, r, module)
	}
	if err != nil {
		r.Close(ctx)
		return nil, err
	}
	return &interpreter{runtime: r, module: module}, nil
})

// 不实例化 WASI 的系统调用实现。C 运行时初始化只需要空环境和虚拟时钟；
// 文件、目录、标准流、轮询均返回权限错误，进程退出只会终止这个 WASM 实例。
func installStubs(ctx context.Context, r wazero.Runtime, module wazero.CompiledModule) error {
	const wasi = "wasi_snapshot_preview1"
	builder := r.NewHostModuleBuilder(wasi)
	for _, def := range module.ImportedFunctions() {
		ns, name, _ := def.Import()
		if ns != wasi {
			return fmt.Errorf("解释器依赖意外模块 %s", ns)
		}
		builder.NewFunctionBuilder().WithGoModuleFunction(api.GoModuleFunc(func(_ context.Context, mod api.Module, args []uint64) {
			const denied = 76 // WASI errno NOTCAPABLE
			switch name {
			case "environ_sizes_get":
				if mod.Memory().WriteUint32Le(uint32(args[0]), 0) && mod.Memory().WriteUint32Le(uint32(args[1]), 0) {
					args[0] = 0
					return
				}
			case "environ_get":
				args[0] = 0
				return
			case "clock_time_get":
				if mod.Memory().WriteUint64Le(uint32(args[2]), 0) {
					args[0] = 0
					return
				}
			case "proc_exit":
				panic("脚本运行时已退出") // wazero 捕获并终止当前调用。
			}
			args[0] = denied
		}), def.ParamTypes(), def.ResultTypes()).Export(name)
	}
	_, err := builder.Instantiate(ctx)
	return err
}

// evaluate 的入参是由 Nodex 组合的 JS 源码；返回它产生的 JSON 文本。
// 调用者设置 deadline。解释器在 WASM 指令层中断，脚本的异常处理器无法吞掉超时。
func evaluate(ctx context.Context, source string, compileOnly bool) ([]byte, error) {
	host, err := loadInterpreter()
	if err != nil {
		return nil, err
	}
	guest, err := host.runtime.InstantiateModule(ctx, host.module, wazero.NewModuleConfig().WithName("").WithStartFunctions("_initialize"))
	if err != nil {
		return nil, err
	}
	defer guest.Close(context.Background())
	call := func(name string, args ...uint64) (uint64, error) {
		results, err := guest.ExportedFunction(name).Call(ctx, args...)
		if err != nil || len(results) == 0 {
			return 0, err
		}
		return results[0], nil
	}
	rt, err := call(qjs.ExportJSNewRuntime)
	if err != nil || rt == 0 {
		return nil, errors.New("无法创建脚本运行时")
	}
	if _, err = call(qjs.ExportJSSetMemoryLimit, rt, heapLimit); err != nil {
		return nil, err
	}
	if _, err = call(qjs.ExportJSSetMaxStackSize, rt, stackLimit); err != nil {
		return nil, err
	}
	js, err := call(qjs.ExportJSNewContext, rt)
	if err != nil || js == 0 {
		return nil, errors.New("无法创建脚本上下文")
	}
	// 常量字符串、结果长度（4 字节）和源码连续存放，用一份实例内缓冲区即可。
	const filename = "routing.js\x00"
	const prefix = filename + "stack\x00\x00\x00\x00" // 长度字段按 4 字节对齐。
	ptr, err := call(qjs.ExportMalloc, uint64(len(prefix)+4+len(source)+1))
	if err != nil || ptr == 0 {
		return nil, errors.New("脚本输入超过内存上限")
	}
	lengthPtr := ptr + uint64(len(prefix))
	codePtr := lengthPtr + 4
	mem := guest.Memory()
	if !mem.WriteString(uint32(ptr), prefix) || !mem.WriteString(uint32(codePtr), source) || !mem.WriteByte(uint32(codePtr)+uint32(len(source)), 0) {
		return nil, errors.New("无法载入脚本")
	}
	flags := uint64(qjs.JSEvalTypeGlobal)
	if compileOnly {
		flags |= qjs.JSEvalFlagCompile
	}
	result, err := call(qjs.ExportJSEval, js, codePtr, uint64(len(source)), ptr, flags)
	if err != nil {
		return nil, err
	}
	failed := result == qjs.JSValueException
	if compileOnly && !failed {
		return nil, nil
	}
	if failed {
		result, err = call(qjs.ExportJSGetException, js)
		if err != nil {
			return nil, err
		}
	}
	str, err := call(qjs.ExportJSToCStringLen2, js, lengthPtr, result, 0)
	if err != nil || str == 0 {
		return nil, errors.New("无法读取脚本结果")
	}
	length, ok := mem.ReadUint32Le(uint32(lengthPtr))
	if !ok || length > outputLimit {
		return nil, errors.New("脚本输出超过 2 MiB 上限")
	}
	if failed && length > 320 {
		length = 320
	}
	raw, ok := mem.Read(uint32(str), length)
	if !ok || !utf8.Valid(raw) && !failed {
		return nil, errors.New("脚本输出不是有效文本")
	}
	if failed {
		message := strings.ToValidUTF8(string(raw), "�")
		if compileOnly {
			message += syntaxLocation(call, mem, js, result, ptr+uint64(len(filename)), lengthPtr)
		}
		return nil, errors.New(message)
	}
	return append([]byte(nil), raw...), nil
}

// 只读取 QuickJS 编译器创建的异常。没有位置信息时仍保留原始错误。
func syntaxLocation(call wasmCall, mem api.Memory, js, exception, stackKey, lengthPtr uint64) string {
	stack, err := call(qjs.ExportJSGetPropertyStr, js, exception, stackKey)
	if err != nil {
		return ""
	}
	address, err := call(qjs.ExportJSToCStringLen2, js, lengthPtr, stack, 0)
	if err != nil || address == 0 {
		return ""
	}
	size, ok := mem.ReadUint32Le(uint32(lengthPtr))
	buf, read := mem.Read(uint32(address), min(size, 320))
	if !ok || !read {
		return ""
	}
	_, location, found := strings.Cut(string(buf), "routing.js:")
	if !found {
		return ""
	}
	line, _, _ := strings.Cut(location, "\n")
	return "（routing.js:" + strings.TrimSpace(line) + "）"
}
