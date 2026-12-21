/**
 * Enforces single-line Conventional Commits (`type: <summary>`) via Lefthook `commit-msg`.
 */
export default {
  extends: ["@commitlint/config-conventional"],
  rules: {
    "body-max-length": [2, "always", 0],
    "footer-max-length": [2, "always", 0],
    "header-max-length": [2, "always", 100],
  },
};
