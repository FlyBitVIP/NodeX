#pragma once

#include <windows.h>
#include <bcrypt.h>
#include <wincrypt.h>
#include <wintrust.h>
#include <softpub.h>
#include <array>
#include <cstdio>
#include <filesystem>
#include <string>
#include <string_view>

#if __has_include("WindowsUpdateSigningPin.h")
#include "WindowsUpdateSigningPin.h"
#else
inline constexpr wchar_t NodexWindowsUpdateCertificateSha256[] = L"";
#endif

namespace nodex::windows_update {
namespace detail {

struct TrustState {
  GUID policy = WINTRUST_ACTION_GENERIC_VERIFY_V2;
  WINTRUST_DATA data{};

  ~TrustState() {
    if (data.hWVTStateData) {
      data.dwStateAction = WTD_STATEACTION_CLOSE;
      WinVerifyTrust(nullptr, &policy, &data);
    }
  }
};

inline bool PublisherMatches(PCCERT_CONTEXT certificate, std::wstring_view expected) {
  auto length = CertGetNameStringW(certificate, CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, nullptr, nullptr, 0);
  if (length < 2 || expected.size() != length - 1) return false;
  std::wstring publisher(length, L'\0');
  if (CertGetNameStringW(certificate, CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, nullptr, publisher.data(), length) != length)
    return false;
  return CompareStringOrdinal(publisher.data(), static_cast<int>(length - 1),
      expected.data(), static_cast<int>(expected.size()), TRUE) == CSTR_EQUAL;
}

inline bool MatchesBuildCertificate(PCCERT_CONTEXT certificate) {
  constexpr std::wstring_view pin{NodexWindowsUpdateCertificateSha256};
  std::array<BYTE, 32> hash{};
  if (pin.size() != hash.size() * 2) return false;
  DWORD length = static_cast<DWORD>(hash.size());
  if (!CryptHashCertificate2(BCRYPT_SHA256_ALGORITHM, 0, nullptr,
      certificate->pbCertEncoded, certificate->cbCertEncoded, hash.data(), &length) || length != hash.size())
    return false;
  constexpr wchar_t hex[] = L"0123456789abcdef";
  std::array<wchar_t, 64> encoded{};
  for (size_t i = 0; i < hash.size(); ++i) {
    encoded[i * 2] = hex[hash[i] >> 4];
    encoded[i * 2 + 1] = hex[hash[i] & 15];
  }
  return CompareStringOrdinal(encoded.data(), static_cast<int>(encoded.size()),
      pin.data(), static_cast<int>(pin.size()), TRUE) == CSTR_EQUAL;
}

inline bool OnlyUntrustedSelfSignedRoot(CRYPT_PROVIDER_DATA const& provider, CRYPT_PROVIDER_SGNR const& signer) {
  // 只处理签名有效但缺少系统根信任的单张自签证书。撤销、不适用、过期及其他链错误一律拒绝。
  if (provider.dwError != ERROR_SUCCESS || !provider.padwTrustStepErrors || !provider.cdwTrustStepErrors ||
      signer.dwError != ERROR_SUCCESS || signer.csCertChain != 1 || !signer.pasCertChain[0].fSelfSigned ||
      signer.pasCertChain[0].dwRevokedReason != 0)
    return false;
  auto chain = signer.pChainContext;
  if (!chain || chain->TrustStatus.dwErrorStatus != CERT_TRUST_IS_UNTRUSTED_ROOT ||
      chain->cChain != 1 || !chain->rgpChain || !chain->rgpChain[0] || chain->rgpChain[0]->cElement != 1)
    return false;
  for (DWORD i = 0; i < provider.cdwTrustStepErrors; ++i) {
    auto error = provider.padwTrustStepErrors[i];
    if (error != ERROR_SUCCESS && error != static_cast<DWORD>(CERT_E_UNTRUSTEDROOT)) return false;
  }
  auto certificate = signer.pasCertChain[0].pCert;
  return CertVerifyTimeValidity(nullptr, certificate->pCertInfo) == 0;
}

} // namespace detail

// 调用方先持有只读文件锁，并再次校验已验签清单中的整包 SHA-256。
inline bool TrustedInstaller(std::filesystem::path const& path, std::wstring_view expectedPublisher,
    HANDLE file, std::string* errorMessage = nullptr) {
  auto reject = [errorMessage](std::string message) {
    if (errorMessage) *errorMessage = message;
    return false;
  };
  if (expectedPublisher.empty() || !file || file == INVALID_HANDLE_VALUE)
    return reject("无法读取安装包或发布清单中的发布者。");
  WINTRUST_FILE_INFO info{sizeof(info), path.c_str(), file, nullptr};
  detail::TrustState state;
  state.data.cbStruct = sizeof(state.data);
  state.data.dwUIChoice = WTD_UI_NONE;
  state.data.dwUnionChoice = WTD_CHOICE_FILE;
  state.data.pFile = &info;
  state.data.dwStateAction = WTD_STATEACTION_VERIFY;
  state.data.dwProvFlags = WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT;
  auto status = WinVerifyTrust(nullptr, &state.policy, &state.data);
  if (status != ERROR_SUCCESS && status != CERT_E_UNTRUSTEDROOT) {
    char code[11]{};
    std::snprintf(code, sizeof(code), "0x%08lX", static_cast<unsigned long>(status));
    return reject(std::string("Windows 校验安装包数字签名失败（") + code + "）。");
  }

  auto provider = WTHelperProvDataFromStateData(state.data.hWVTStateData);
  auto signer = provider ? WTHelperGetProvSignerFromChain(provider, 0, FALSE, 0) : nullptr;
  if (!signer || !signer->csCertChain || !signer->pasCertChain || !signer->pasCertChain[0].pCert)
    return reject("Windows 未返回安装包的签名证书。");
  auto certificate = signer->pasCertChain[0].pCert;
  if (!detail::PublisherMatches(certificate, expectedPublisher))
    return reject("安装包的发布者与签名清单不一致。");
  if (!detail::MatchesBuildCertificate(certificate))
    return reject("安装包的签名证书指纹与客户端内置的发布证书不一致。");
  if (status != ERROR_SUCCESS && !detail::OnlyUntrustedSelfSignedRoot(*provider, *signer))
    return reject("安装包签名证书未通过 Windows 证书链校验。");
  return true;
}

} // namespace nodex::windows_update
