## 2026-12-18 — Git's own error text no longer slips into CodeShip's errors

- Two checkpoint errors could repeat Git's error text word for word: a checkpoint lookup Git refused, and a failed sparse-checkout check. That text can hold a path, a remote address or an e-mail address. These errors now show only the shape of Git's message, as every other Git error already did.
- For contributors: Git's stderr is now an opaque value instead of a string. Passing it to an error's text fails the type check, and text or logs built from it by mistake read `<redacted:git stderr>`. Code that shows it goes through `gitErrorLines` or `gitDiagnosticLine`, and code that parses it reads it with `Redacted.value`.
