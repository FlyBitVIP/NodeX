#pragma once
#include <windows.h>
#include <wincodec.h>
#include <shlwapi.h>
#include <winrt/base.h>
#include <winrt/Windows.Storage.h>
#include <winrt/Windows.Storage.Streams.h>
#include <filesystem>
#include <vector>
#include <string>
#include <algorithm>
#include <stdexcept>
#include <cstdint>
#include <cwctype>

namespace NodexAppearance {
namespace fs = std::filesystem;
struct Background {fs::path file; std::wstring name; UINT width{}, height{};};
inline void VerifyDirectory(fs::path const& directory) {
  auto attributes = GetFileAttributesW(directory.c_str());
  if (attributes == INVALID_FILE_ATTRIBUTES || !(attributes & FILE_ATTRIBUTE_DIRECTORY) || (attributes & FILE_ATTRIBUTE_REPARSE_POINT)) throw std::runtime_error("BACKGROUND_DIRECTORY_INVALID");
}
inline void SafeDirectory(fs::path const& directory) {
  fs::create_directories(directory);
  VerifyDirectory(directory);
}
inline std::vector<BYTE> ReadImage(fs::path const& file, size_t maximum = 20 * 1024 * 1024, bool managed = false) {
  auto handle = CreateFileW(file.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
      managed ? FILE_FLAG_OPEN_REPARSE_POINT : FILE_ATTRIBUTE_NORMAL, nullptr);
  if (handle == INVALID_HANDLE_VALUE) throw std::runtime_error("BACKGROUND_READ_FAILED");
  struct Close {HANDLE value; ~Close() {CloseHandle(value);}} close{handle};
  BY_HANDLE_FILE_INFORMATION info{};
  if (managed && (!GetFileInformationByHandle(handle, &info) ||
      info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))) throw std::runtime_error("BACKGROUND_URI_INVALID");
  LARGE_INTEGER size{};
  if (!GetFileSizeEx(handle, &size) || size.QuadPart <= 0 || static_cast<uint64_t>(size.QuadPart) > maximum) throw std::runtime_error("BACKGROUND_TOO_LARGE");
  std::vector<BYTE> bytes(static_cast<size_t>(size.QuadPart)); DWORD copied{};
  if (!ReadFile(handle, bytes.data(), static_cast<DWORD>(bytes.size()), &copied, nullptr) || copied != bytes.size()) throw std::runtime_error("BACKGROUND_READ_FAILED");
  return bytes;
}
inline std::wstring FileUri(fs::path const& file) {
  auto path = file.generic_wstring();
  auto size = WideCharToMultiByte(CP_UTF8, 0, path.data(), static_cast<int>(path.size()), nullptr, 0, nullptr, nullptr);
  std::string utf8(size, '\0'); WideCharToMultiByte(CP_UTF8, 0, path.data(), static_cast<int>(path.size()), utf8.data(), size, nullptr, nullptr);
  std::wstring result = L"file:///"; constexpr wchar_t hex[] = L"0123456789ABCDEF";
  for (auto byte : utf8) {
    auto value = static_cast<unsigned char>(byte);
    if (value >= 'a' && value <= 'z' || value >= 'A' && value <= 'Z' || value >= '0' && value <= '9' || value == '/' || value == ':' || value == '-' || value == '_' || value == '.' || value == '~') result += static_cast<wchar_t>(value);
    else {result += L'%'; result += hex[value >> 4]; result += hex[value & 15];}
  }
  return result;
}
inline std::wstring UniqueName() {
  GUID id{}; winrt::check_hresult(CoCreateGuid(&id)); wchar_t text[40]{}; StringFromGUID2(id, text, 40);
  std::wstring name = L"background-";
  for (auto value : text) if (value >= L'0' && value <= L'9' || value >= L'a' && value <= L'f' || value >= L'A' && value <= L'F') name += static_cast<wchar_t>(towlower(value));
  return name + L".png";
}
inline Background ImportBytes(std::vector<BYTE> const& bytes, std::wstring name, fs::path const& directory, bool allowWebp = false) {
  winrt::com_ptr<IStream> memory; memory.attach(SHCreateMemStream(bytes.data(), static_cast<UINT>(bytes.size())));
  if (!memory) throw std::runtime_error("BACKGROUND_READ_FAILED");
  winrt::com_ptr<IWICImagingFactory> factory;
  winrt::check_hresult(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(factory.put())));
  winrt::com_ptr<IWICBitmapDecoder> decoder;
  winrt::check_hresult(factory->CreateDecoderFromStream(memory.get(), nullptr, WICDecodeMetadataCacheOnDemand, decoder.put()));
  GUID container{}; winrt::check_hresult(decoder->GetContainerFormat(&container));
  if (!IsEqualGUID(container, GUID_ContainerFormatPng) && !IsEqualGUID(container, GUID_ContainerFormatJpeg) &&
      !(allowWebp && IsEqualGUID(container, GUID_ContainerFormatWebp))) throw std::runtime_error("BACKGROUND_FORMAT_INVALID");
  winrt::com_ptr<IWICBitmapFrameDecode> frame; winrt::check_hresult(decoder->GetFrame(0, frame.put()));
  UINT width{}, height{}; winrt::check_hresult(frame->GetSize(&width, &height));
  if (!width || !height || static_cast<uint64_t>(width) * height > 40000000) throw std::runtime_error("BACKGROUND_PIXELS_TOO_LARGE");
  auto maximum = (std::max)(width, height);
  UINT targetWidth = maximum > 2560 ? (std::max)(1U, static_cast<UINT>(static_cast<uint64_t>(width) * 2560 / maximum)) : width;
  UINT targetHeight = maximum > 2560 ? (std::max)(1U, static_cast<UINT>(static_cast<uint64_t>(height) * 2560 / maximum)) : height;
  winrt::com_ptr<IWICBitmapSource> bitmap = frame.as<IWICBitmapSource>();
  winrt::com_ptr<IWICBitmapScaler> scaler;
  if (maximum > 2560) {winrt::check_hresult(factory->CreateBitmapScaler(scaler.put())); winrt::check_hresult(scaler->Initialize(frame.get(), targetWidth, targetHeight, WICBitmapInterpolationModeFant)); bitmap = scaler.as<IWICBitmapSource>();}
  SafeDirectory(directory);
  auto destination = directory / UniqueName(), temporary = destination; temporary += L".tmp";
  struct Temp {fs::path file; ~Temp() {if (!file.empty()) DeleteFileW(file.c_str());}} cleanup{temporary};
  winrt::com_ptr<IWICStream> output; winrt::check_hresult(factory->CreateStream(output.put()));
  winrt::check_hresult(output->InitializeFromFilename(temporary.c_str(), GENERIC_WRITE));
  winrt::com_ptr<IWICBitmapEncoder> encoder; winrt::check_hresult(factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, encoder.put()));
  winrt::check_hresult(encoder->Initialize(output.get(), WICBitmapEncoderNoCache));
  winrt::com_ptr<IWICBitmapFrameEncode> encodedFrame; winrt::com_ptr<IPropertyBag2> properties;
  winrt::check_hresult(encoder->CreateNewFrame(encodedFrame.put(), properties.put())); winrt::check_hresult(encodedFrame->Initialize(properties.get()));
  winrt::check_hresult(encodedFrame->SetSize(targetWidth, targetHeight)); winrt::check_hresult(encodedFrame->SetResolution(96, 96));
  WICPixelFormatGUID format = GUID_WICPixelFormat32bppBGRA; winrt::check_hresult(encodedFrame->SetPixelFormat(&format));
  winrt::com_ptr<IWICFormatConverter> converter; winrt::check_hresult(factory->CreateFormatConverter(converter.put()));
  winrt::check_hresult(converter->Initialize(bitmap.get(), format, WICBitmapDitherTypeNone, nullptr, 0, WICBitmapPaletteTypeCustom));
  winrt::check_hresult(encodedFrame->WriteSource(converter.get(), nullptr)); winrt::check_hresult(encodedFrame->Commit()); winrt::check_hresult(encoder->Commit());
  encodedFrame = nullptr; encoder = nullptr; output = nullptr;
  if (!MoveFileExW(temporary.c_str(), destination.c_str(), MOVEFILE_WRITE_THROUGH)) throw std::runtime_error("BACKGROUND_SAVE_FAILED");
  cleanup.file.clear(); return {destination, std::move(name), targetWidth, targetHeight};
}
inline Background Import(fs::path const& source, fs::path const& directory) {
  return ImportBytes(ReadImage(source), source.filename().wstring(), directory);
}
inline bool ManagedName(std::wstring const& name) {
  if (name.size() != 47 || name.substr(0, 11) != L"background-" || name.substr(43) != L".png") return false;
  return std::all_of(name.begin() + 11, name.begin() + 43, [](wchar_t value) {return value >= L'0' && value <= L'9' || value >= L'a' && value <= L'f';});
}
inline fs::path ManagedUriPath(std::wstring const& uri) {
  // FileUri 按 UTF-8 转义；旧式 PathCreateFromUrlW 对中文转义的解码依赖系统代码页。
  // 仅接受应用生成的绝对盘符 URI。按 UTF-8 严格解码后校验目录和文件前缀。
  if (uri.rfind(L"file:///", 0) != 0 || uri.size() > 32768) throw std::runtime_error("BACKGROUND_URI_INVALID");
  auto hex = [](wchar_t value) -> int {if (value >= L'0' && value <= L'9') return value - L'0'; if (value >= L'A' && value <= L'F') return value - L'A' + 10; if (value >= L'a' && value <= L'f') return value - L'a' + 10; return -1;};
  std::string bytes;
  for (size_t index = 8; index < uri.size(); ++index) {
    auto value = uri[index];
    if (value == L'%') {
      if (index + 2 >= uri.size()) throw std::runtime_error("BACKGROUND_URI_INVALID");
      auto first = hex(uri[index + 1]), second = hex(uri[index + 2]);
      if (first < 0 || second < 0) throw std::runtime_error("BACKGROUND_URI_INVALID");
      auto decoded = first * 16 + second; if (!decoded) throw std::runtime_error("BACKGROUND_URI_INVALID");
      bytes += static_cast<char>(decoded); index += 2;
    } else {if (value > 127 || value == L'?' || value == L'#' || value == L'\\') throw std::runtime_error("BACKGROUND_URI_INVALID"); bytes += static_cast<char>(value);}
  }
  auto length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, bytes.data(), static_cast<int>(bytes.size()), nullptr, 0);
  if (length <= 3) throw std::runtime_error("BACKGROUND_URI_INVALID");
  std::wstring path(length, L'\0');
  if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, bytes.data(), static_cast<int>(bytes.size()), path.data(), length) || path[1] != L':' || path[2] != L'/' || !iswalpha(path[0])) throw std::runtime_error("BACKGROUND_URI_INVALID");
  return fs::path(path).lexically_normal();
}
inline fs::path ManagedImagePath(fs::path const& directory, std::wstring const& uri) {
  auto file = ManagedUriPath(uri);
  if (!ManagedName(file.filename().wstring()) ||
      CompareStringOrdinal(file.parent_path().c_str(), -1, directory.lexically_normal().c_str(), -1, TRUE) != CSTR_EQUAL)
    throw std::runtime_error("BACKGROUND_URI_INVALID");
  return file.make_preferred();
}
inline winrt::Windows::Foundation::IAsyncOperation<winrt::Windows::Storage::Streams::IRandomAccessStream>
OpenManagedImage(fs::path directory, std::wstring uri) {
  auto path = ManagedImagePath(directory, uri);
  VerifyDirectory(directory);
  const auto handle = CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (handle == INVALID_HANDLE_VALUE) throw std::runtime_error("BACKGROUND_READ_FAILED");
  winrt::handle opened{handle};
  BY_HANDLE_FILE_INFORMATION info{};
  if (!GetFileInformationByHandle(handle, &info) ||
      (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)))
    throw std::runtime_error("BACKGROUND_URI_INVALID");
  // 以受控的原生路径打开图片。URI 经系统规范化时可能破坏 UTF-8 转义后的中文目录名。
  const auto file = co_await winrt::Windows::Storage::StorageFile::GetFileFromPathAsync(path.wstring());
  co_return co_await file.OpenReadAsync();
}
inline unsigned Prune(fs::path const& directory, std::wstring const& keepUri) {
  fs::path keep;
  if (!keepUri.empty()) {
    keep = ManagedImagePath(directory, keepUri);
  } else if (!fs::exists(directory)) return 0;
  SafeDirectory(directory);
  if (!keep.empty()) {
    auto keepAttributes = GetFileAttributesW(keep.c_str());
    if (keepAttributes == INVALID_FILE_ATTRIBUTES || keepAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) throw std::runtime_error("BACKGROUND_URI_INVALID");
  }
  unsigned removed{};
  for (auto const& entry : fs::directory_iterator(directory)) {
    if (entry.path() == keep || !ManagedName(entry.path().filename().wstring())) continue;
    auto attributes = GetFileAttributesW(entry.path().c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES || attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) continue;
    if (DeleteFileW(entry.path().c_str())) ++removed; // 旧图仍被占用时跳过删除，不影响新背景的保存结果。
  }
  return removed;
}
}
