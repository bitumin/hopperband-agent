// Shared by the tester and by `npm run attest`. Hopperband itself applies the same rule when a pass
// is reported (src/testfiles.ts in the Hopperband repository); test/testfiles.test.mjs there keeps the two in step.

/**
 * Which of the files a pull request changes are the tests it is judged by. The test command comes
 * from main, but the files it runs come from the pull request, so a pull request can make itself
 * pass by weakening them. That cannot be decided here (honest work changes tests too), so it is
 * reported, and a pass is not sent to Hopperband until the reviewer has read those changes.
 * Counted as tests: hopperband.json, anything the recipe lists under `tests`, any file the test
 * command names, and files that look like tests by their path.
 */
export function testFilesAmong(changed, recipe) {
  const listed = Array.isArray(recipe.tests) ? recipe.tests.filter((t) => typeof t === "string" && t !== "").slice(0, 50) : [];
  const named = new Set(String(recipe.test ?? "").split(/[\s;&|()"'=]+/).map((word) => word.replace(/^\.\//, "")));
  const looksLikeTest = /(^|\/)(tests?|__tests__|specs?|e2e)\/|(^|\/)tests?([._-][^/]*)?\.[a-z0-9]+$|[._-](test|spec)\.[^/]+$|(^|\/)(conftest\.py|Makefile|package\.json)$/i;
  return changed.filter(
    (file) =>
      file === "hopperband.json" ||
      named.has(file) ||
      listed.some((t) => file === t || file.startsWith(t.endsWith("/") ? t : `${t}/`)) ||
      looksLikeTest.test(file),
  );
}
