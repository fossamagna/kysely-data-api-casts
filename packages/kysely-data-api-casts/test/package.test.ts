// Whether the repository and README links can be followed from the npm page.
import { readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";

const read = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

it("package.json points at the repository", () => {
  const pkg = JSON.parse(read("package.json")) as Record<string, unknown>;
  expect(pkg.repository).toEqual({
    type: "git",
    url: "git+https://github.com/fossamagna/kysely-data-api-casts.git",
    directory: "packages/kysely-data-api-casts",
  });
  expect(pkg.homepage).toMatch(/^https:\/\/github\.com\/fossamagna\/kysely-data-api-casts/);
  expect(pkg.bugs).toEqual({ url: "https://github.com/fossamagna/kysely-data-api-casts/issues" });
});

it("README has no relative links (they break on npm)", () => {
  const links = [...read("README.md").matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1]!);
  expect(links.filter((link) => !/^(https?:|#)/.test(link))).toEqual([]);
});
