"use strict";
/* Runs before `npm test`: the DOM-based tests need jsdom (a dev-only dependency that is not shipped in the zip). */
try {
  require.resolve("jsdom");
} catch (_) {
  console.error("\nThe DOM tests need jsdom, which is a dev dependency. Run `npm install` once, then `npm test` again.\n");
  process.exit(1);
}
