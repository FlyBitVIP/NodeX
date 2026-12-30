param(
    [Parameter(Mandatory)][string]$MetadataFile,
    [Parameter(Mandatory)][string]$OutputFile
)
$ErrorActionPreference = 'Stop'

# 桌面 EXE 通过应用清单激活 RNW 类。类名和工厂信息来自 NuGet 选定的 WinMD。
$stream = [IO.File]::OpenRead($MetadataFile)
try {
    $pe = [System.Reflection.PortableExecutable.PEReader]::new($stream)
    $reader = [System.Reflection.Metadata.PEReaderExtensions]::GetMetadataReader(
        $pe, [System.Reflection.Metadata.MetadataReaderOptions]::None)
    $classes = [Collections.Generic.SortedDictionary[string,string]]::new([StringComparer]::Ordinal)
    foreach ($handle in $reader.TypeDefinitions) {
        $type = $reader.GetTypeDefinition($handle)
        $hasFactory = $false
        $threading = $null
        foreach ($attributeHandle in $type.GetCustomAttributes()) {
            $attribute = $reader.GetCustomAttribute($attributeHandle)
            if ($attribute.Constructor.Kind -ne 'MemberReference') { continue }
            $constructor = $reader.GetMemberReference([System.Reflection.Metadata.MemberReferenceHandle]$attribute.Constructor)
            if ($constructor.Parent.Kind -ne 'TypeReference') { continue }
            $attributeType = $reader.GetTypeReference([System.Reflection.Metadata.TypeReferenceHandle]$constructor.Parent)
            if ($reader.GetString($attributeType.Namespace) -ne 'Windows.Foundation.Metadata') { continue }
            switch ($reader.GetString($attributeType.Name)) {
                'ActivatableAttribute' { $hasFactory = $true }
                'StaticAttribute' { $hasFactory = $true }
                'ThreadingAttribute' {
                    # 自定义特性的头两个字节是 ECMA-335 序言，之后是 ThreadingModel 枚举。
                    $model = [BitConverter]::ToInt32($reader.GetBlobBytes($attribute.Value), 2)
                    $threading = @{1='sta'; 2='mta'; 3='both'}[$model]
                }
            }
        }
        if ($hasFactory) {
            $name = $reader.GetString($type.Namespace) + '.' + $reader.GetString($type.Name)
            if (!$threading) { throw "未识别 WinRT 类的线程模型：$name" }
            $classes.Add($name, $threading)
        }
    }
} finally {
    if ($pe) { $pe.Dispose() }
    $stream.Dispose()
}
if (!$classes.ContainsKey('Microsoft.ReactNative.ReactNativeAppBuilder')) { throw 'RNW 元数据缺少启动工厂。' }
$declarations = foreach ($entry in $classes.GetEnumerator()) {
    '    <winrt:activatableClass name="{0}" threadingModel="{1}" />' -f $entry.Key, $entry.Value
}
$content = @(
    '<?xml version="1.0" encoding="utf-8"?>'
    '<assembly manifestVersion="1.0" xmlns="urn:schemas-microsoft-com:asm.v1" xmlns:winrt="urn:schemas-microsoft-com:winrt.v1">'
    '  <file name="Microsoft.ReactNative.dll">'
    $declarations
    '  </file>'
    '</assembly>'
) -join [Environment]::NewLine
if (!(Test-Path -LiteralPath $OutputFile) -or [IO.File]::ReadAllText($OutputFile) -cne $content) {
    [IO.File]::WriteAllText($OutputFile, $content, [Text.UTF8Encoding]::new($false))
}
