/**
 * Frontend module architecture and dependency seam rules enforced via dependency-cruiser.
 * Runs via `mise run depcruise` in CI and `pre-push` with content caching enabled (never in `pre-commit`).
 */
/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment: "Frontend production modules must remain acyclic.",
      from: {
        path: "^apps/desktop/ui/",
        pathNot: "^apps/desktop/ui/components/ui/",
      },
      to: {
        circular: true,
      },
    },
    {
      name: "ui-lib-state-no-business-layer",
      severity: "error",
      comment:
        "Shared ui/lib and ui/state modules must not reverse-import features, components, i18n, or App.tsx.",
      from: {
        path: "^apps/desktop/ui/(?:lib|state)/",
      },
      to: {
        path: "^apps/desktop/ui/(?:features|components|i18n)/|^apps/desktop/ui/App\\.tsx$",
      },
    },
    {
      name: "ui-components-agent-no-features-or-app",
      severity: "error",
      comment:
        "Shared ui/components and ui/agent modules must not reverse-import ui/features or App.tsx.",
      from: {
        path: "^apps/desktop/ui/(?:components|agent)/",
        pathNot: "^apps/desktop/ui/components/ui/",
      },
      to: {
        path: "^apps/desktop/ui/features/|^apps/desktop/ui/App\\.tsx$",
      },
    },
    {
      name: "ui-features-no-sibling-domain",
      severity: "error",
      comment:
        "Feature domains must not import sibling feature domains directly; compose cross-domain views in features/shell.",
      from: {
        path: "^apps/desktop/ui/features/([^/]+)/",
        pathNot: "^apps/desktop/ui/features/shell/",
      },
      to: {
        path: "^apps/desktop/ui/features/(?!$1(?:/|$))",
      },
    },
    {
      name: "tauri-api-only-in-agent-bridge",
      severity: "error",
      comment:
        "Within apps/desktop/ui/, only ui/agent/bridge.ts may import @tauri-apps/api/* (alongside generated bindings in @pamu/contracts).",
      from: {
        path: "^apps/desktop/ui/",
        pathNot:
          "^apps/desktop/ui/agent/bridge\\.ts$|^apps/desktop/ui/components/ui/",
      },
      to: {
        path: "(?:^|/)@tauri-apps/api(?:/|$)",
      },
    },
    {
      name: "ui-no-test-imports",
      severity: "error",
      comment:
        "Production desktop UI code must never import test helpers (#test/* or apps/desktop/test/**).",
      from: {
        path: "^apps/desktop/ui/",
        pathNot: "^apps/desktop/ui/components/ui/",
      },
      to: {
        path: "^apps/desktop/test/|^#test(?:/|$)",
      },
    },
  ],
  options: {
    doNotFollow: {
      path: [
        "node_modules",
        "^packages/contracts/",
        "^apps/desktop/ui/components/ui/",
        "^apps/desktop/test/",
      ],
    },
    exclude: {
      path: ["\\.d\\.ts$"],
    },
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: "apps/desktop/tsconfig.json",
    },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"],
      mainFields: ["module", "main", "types", "typings"],
    },
    reporterOptions: {
      text: {
        highlightFocused: true,
      },
    },
  },
};
