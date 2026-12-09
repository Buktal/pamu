declare module "spdx-satisfies" {
  export default function satisfies(
    expression: string,
    allowedLicenses: readonly string[],
  ): boolean;
}
