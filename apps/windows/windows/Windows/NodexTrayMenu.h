#pragma once
#include <windows.h>
#include <oleacc.h>
#include <algorithm>
#include <array>

// 菜单仅自绘明暗配色，命中测试、键盘导航和屏幕边界由系统处理。
class NodexTrayMenu {
 public:
  enum Command : UINT {Show = 1, Exit, Start, Stop, Rule, Global, Direct, AutoOn, AutoOff};
  // JS 只传它从共享 controller 读到的状态；原生菜单不推测内核/系统开机项是否生效。
  enum Flags : UINT {Running = 1, Power = 2, Mode = 4, IsRule = 8, IsGlobal = 16, IsDirect = 32,
                     Startup = 64, AutoEnabled = 128, ChangingCore = 512};
  NodexTrayMenu(bool dark, bool exiting, UINT dpi, UINT flags = 0, bool pending = false) noexcept
      : menu_(CreatePopupMenu()), dark_(dark), dpi_(dpi ? dpi : USER_DEFAULT_SCREEN_DPI) {
    if (!menu_) return;
    const bool ready = !pending && !exiting;
    Add(Show, L"显示", true);
    Add(flags & Running ? Stop : Start, flags & Running ? L"停止" : L"启动", ready && (flags & Power));
    Separator();
    Add(Rule, L"规则", ready && (flags & Mode), flags & IsRule);
    Add(Global, L"全局", ready && (flags & Mode), flags & IsGlobal);
    Add(Direct, L"直连", ready && (flags & Mode), flags & IsDirect);
    Separator();
    Add(flags & AutoEnabled ? AutoOff : AutoOn, L"自启动", ready && (flags & Startup), flags & AutoEnabled);
    Separator();
    Add(Exit, L"退出", ready && !(flags & ChangingCore));

    HIGHCONTRASTW contrast{sizeof(contrast)};
    if (SystemParametersInfoW(SPI_GETHIGHCONTRAST, sizeof(contrast), &contrast, 0) && (contrast.dwFlags & HCF_HIGHCONTRASTON)) return;
    background_ = CreateSolidBrush(Background());
    MENUINFO info{sizeof(info)};
    info.fMask = MIM_BACKGROUND;
    info.hbrBack = background_;
    if (!background_ || !SetMenuInfo(menu_, &info)) return;

    NONCLIENTMETRICSW metrics{sizeof(metrics)};
    if (SystemParametersInfoForDpi(SPI_GETNONCLIENTMETRICS, sizeof(metrics), &metrics, 0, dpi_)) {
      // LOGFONT 的负数表示字符高度，正数表示字元高度；两者均按当前 DPI 加大 2 DIP。
      if (metrics.lfMenuFont.lfHeight != 0) metrics.lfMenuFont.lfHeight += metrics.lfMenuFont.lfHeight < 0 ? -Scale(2) : Scale(2);
      font_ = CreateFontIndirectW(&metrics.lfMenuFont);
    }
    // 为每个自绘项保留系统辅助功能名称与 Win32 勾选/禁用状态。
    for (UINT i = 0; i < count_; ++i)
      SetOwnerDrawn(i, &entries_[i], MFT_OWNERDRAW | (entries_[i].pszWText ? 0 : MFT_SEPARATOR));
  }
  NodexTrayMenu(const NodexTrayMenu&) = delete;
  NodexTrayMenu& operator=(const NodexTrayMenu&) = delete;
  ~NodexTrayMenu() {
    if (menu_) DestroyMenu(menu_);
    if (font_) DeleteObject(font_);
    if (background_) DeleteObject(background_);
  }

  HMENU Handle() const noexcept {return menu_;}
  static const char* Action(UINT id) noexcept {
    switch (id) {
      case Start: return "start"; case Stop: return "stop";
      case Rule: return "rule"; case Global: return "global"; case Direct: return "direct";
      case AutoOn: return "autoOn"; case AutoOff: return "autoOff";
      default: return nullptr;
    }
  }

  bool Measure(MEASUREITEMSTRUCT& item) const noexcept {
    auto entry = Entry(item.CtlType, item.itemData);
    if (!entry) return false;
    item.itemWidth = Scale(128);
    item.itemHeight = Scale(32);
    if (!entry->pszWText) {item.itemHeight = Scale(7); return true;}
    if (auto dc = GetDC(nullptr)) {
      auto previous = SelectObject(dc, Font());
      SIZE text{};
      if (GetTextExtentPoint32W(dc, entry->pszWText, entry->cchWText, &text)) {
        item.itemWidth = (std::max)(item.itemWidth, static_cast<UINT>(text.cx + Scale(42)));
        item.itemHeight = (std::max)(item.itemHeight, static_cast<UINT>(text.cy + Scale(8)));
      }
      SelectObject(dc, previous);
      ReleaseDC(nullptr, dc);
    }
    return true;
  }

  bool Draw(DRAWITEMSTRUCT const& item) const noexcept {
    auto entry = Entry(item.CtlType, item.itemData);
    if (!entry || item.hwndItem != reinterpret_cast<HWND>(menu_)) return false;
    auto dc = item.hDC;
    int saved = SaveDC(dc);
    if (!saved) return false;
    auto bounds = item.rcItem;
    bool disabled = (item.itemState & (ODS_DISABLED | ODS_GRAYED)) != 0;
    bool highlighted = !disabled && (item.itemState & (ODS_SELECTED | ODS_HOTLIGHT)) != 0;
    auto fill = static_cast<HBRUSH>(GetStockObject(DC_BRUSH));
    SetDCBrushColor(dc, highlighted ? (dark_ ? RGB(28,28,30) : RGB(236,238,241)) : Background());
    FillRect(dc, &bounds, fill);
    InflateRect(&bounds, -Scale(12), 0);
    if (!entry->pszWText) {
      bounds.top += (bounds.bottom - bounds.top) / 2;
      bounds.bottom = bounds.top + Scale(1);
      SetDCBrushColor(dc, dark_ ? RGB(51,51,55) : RGB(221,224,229));
      FillRect(dc, &bounds, fill);
    } else {
      SelectObject(dc, Font());
      SetBkMode(dc, TRANSPARENT);
      const auto ink = disabled ? (dark_ ? RGB(205,209,218) : RGB(101,112,128)) : (dark_ ? RGB(250,251,253) : RGB(29,36,48));
      SetTextColor(dc, ink);
      if (item.itemState & ODS_CHECKED) {
        SelectObject(dc, GetStockObject(DC_PEN)); SetDCPenColor(dc, ink);
        const int x = bounds.left, y = (bounds.top + bounds.bottom) / 2;
        MoveToEx(dc, x, y, nullptr); LineTo(dc, x + Scale(3), y + Scale(3)); LineTo(dc, x + Scale(10), y - Scale(4));
      }
      bounds.left += Scale(19);
      DrawTextW(dc, entry->pszWText, entry->cchWText, &bounds, DT_SINGLELINE | DT_VCENTER | DT_NOPREFIX);
    }
    RestoreDC(dc, saved);
    return true;
  }

 private:
  HMENU menu_{};
  bool dark_{};
  UINT dpi_{};
  HFONT font_{};
  HBRUSH background_{};
  std::array<MSAAMENUINFO, 11> entries_{};
  UINT count_{};

  void Add(Command id, const wchar_t* text, bool enabled, bool checked = false) noexcept {
    if (AppendMenuW(menu_, MF_STRING | (enabled ? 0 : MF_GRAYED) | (checked ? MF_CHECKED : 0), id, text))
      entries_[count_++] = {MSAA_MENU_SIG, static_cast<DWORD>(wcslen(text)), const_cast<wchar_t*>(text)};
  }
  void Separator() noexcept { if (AppendMenuW(menu_, MF_SEPARATOR, 0, nullptr)) ++count_; }

  int Scale(int dip) const noexcept {return (std::max)(1, MulDiv(dip, dpi_, USER_DEFAULT_SCREEN_DPI));}
  HGDIOBJ Font() const noexcept {return font_ ? font_ : GetStockObject(DEFAULT_GUI_FONT);}
  COLORREF Background() const noexcept {return dark_ ? RGB(18,18,19) : RGB(255,255,255);}
  MSAAMENUINFO const* Entry(UINT type, ULONG_PTR data) const noexcept {
    if (type != ODT_MENU) return nullptr;
    auto entry = reinterpret_cast<MSAAMENUINFO const*>(data);
    for (UINT i = 0; i < count_; ++i) if (entry == &entries_[i]) return entry;
    return nullptr;
  }
  void SetOwnerDrawn(UINT index, MSAAMENUINFO* entry, UINT type) noexcept {
    MENUITEMINFOW item{sizeof(item)};
    item.fMask = MIIM_FTYPE | MIIM_DATA;
    item.fType = type;
    item.dwItemData = reinterpret_cast<ULONG_PTR>(entry);
    SetMenuItemInfoW(menu_, index, TRUE, &item);
  }
};
