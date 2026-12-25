/**
 * Bilingual copy for the shared Markdown renderer (code blocks, external links, images, and tables).
 * Owned alongside `components/markdown` and assembled by `i18n/index.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const markdownLocale = defineLocaleBundle({
  "zh-CN": {
    markdown: {
      copied: "已复制",
      copyCode: "复制代码",
      viewDiagram: "查看图表",
      viewCode: "查看源码",
      codeEnableWrap: "开启自动换行",
      codeDisableWrap: "关闭自动换行",
      copyTableMarkdown: "复制 Markdown 表格",
      downloadCsv: "下载 CSV",
      expandTable: "放大查看表格",
      expandDiagram: "放大查看图表",
      copyLink: "复制链接",
      externalImageFallbackTitle: "外部图片",
      externalImageHint: "来自 {{host}} · 为保护隐私未自动加载",
      openExternalImage: "打开链接",
      blockedImageLabel: "已拦截不安全的图片地址",
    },
  },
  "en-US": {
    markdown: {
      copied: "Copied",
      copyCode: "Copy code",
      viewDiagram: "View diagram",
      viewCode: "View source",
      codeEnableWrap: "Wrap long lines",
      codeDisableWrap: "Disable line wrap",
      copyTableMarkdown: "Copy Markdown table",
      downloadCsv: "Download CSV",
      expandTable: "Expand table",
      expandDiagram: "Expand diagram",
      copyLink: "Copy link",
      externalImageFallbackTitle: "External image",
      externalImageHint: "From {{host}} · Not fetched automatically",
      openExternalImage: "Open link",
      blockedImageLabel: "Blocked unsafe image source",
    },
  },
});
