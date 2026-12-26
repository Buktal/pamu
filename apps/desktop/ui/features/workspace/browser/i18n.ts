/**
 * Bilingual copy for the right-pane native child WebView browser preview and DOM element picker.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const browserPreviewLocale = defineLocaleBundle({
  "zh-CN": {
    browserPreview: {
      newTab: "内置浏览器",
      defaultTabTitle: "新标签页",
      back: "后退",
      forward: "前进",
      reload: "刷新",
      addressPlaceholder: "输入 localhost 或网址，按回车打开",
      addressAriaLabel: "浏览器地址栏",
      pickElement: "拾取元素",
      cancelPickElement: "取消拾取",
      pickerActiveHint: "点击页面元素将其引用到输入框，按 Esc 取消",
      openInSystemBrowser: "在系统浏览器中打开",
      closeTabAria: "关闭 {{title}}",
      emptyTitle: "输入地址或打开本地预览",
      emptyDescription:
        "支持 localhost 开发服务、公开网页以及工作区 .html 文件预览",
      errorTitle: "无法打开该地址",
      errorEmptyUrl: "请输入有效的网页地址",
      errorUnsupportedProtocol: "仅支持 http、https 或 about:blank 地址",
      errorInvalidUrl: "地址格式无效，请检查后重试",
      errorNavigationFailed: "导航失败，请检查地址或服务是否已启动",
      errorPickerFailed: "无法启动元素拾取器，请确认页面已加载完成",
      retry: "重试",
      elementAddedToComposer: "已将页面元素引用到输入框",
      elementAddLimitExceeded: "无法添加元素引用：已超出单条消息引用上限",
    },
  },
  "en-US": {
    browserPreview: {
      newTab: "Built-in browser",
      defaultTabTitle: "New tab",
      back: "Back",
      forward: "Forward",
      reload: "Reload",
      addressPlaceholder: "Enter localhost or URL and press Enter",
      addressAriaLabel: "Browser address bar",
      pickElement: "Pick element",
      cancelPickElement: "Cancel picking",
      pickerActiveHint:
        "Click an element to quote it into the composer, or press Esc to cancel",
      openInSystemBrowser: "Open in system browser",
      closeTabAria: "Close {{title}}",
      emptyTitle: "Enter a URL or open a local preview",
      emptyDescription:
        "Supports localhost dev servers, public web pages, and workspace .html files",
      errorTitle: "Cannot open address",
      errorEmptyUrl: "Enter a valid web address",
      errorUnsupportedProtocol:
        "Only http, https, and about:blank URLs are supported",
      errorInvalidUrl: "The address format is invalid",
      errorNavigationFailed:
        "Navigation failed. Verify the address and local server status.",
      errorPickerFailed:
        "Could not start the element picker. Wait for the page to finish loading.",
      retry: "Retry",
      elementAddedToComposer: "Quoted page element into the composer",
      elementAddLimitExceeded:
        "Could not add element quote: per-message quote limit reached",
    },
  },
});
