/**
 * Silences one specific warning, and only that one.
 *
 * `node:sqlite` is still flagged experimental in Node 22, so every test file
 * that touches the store prints the same three lines. Training people to
 * scroll past warnings in test output is how a real one gets missed, so the
 * default printer is replaced with a filter that re-prints everything else.
 */
process.removeAllListeners("warning");
process.on("warning", (warning) => {
  const isSqliteExperimental =
    warning.name === "ExperimentalWarning" && warning.message.includes("SQLite");
  if (!isSqliteExperimental) console.warn(warning);
});
