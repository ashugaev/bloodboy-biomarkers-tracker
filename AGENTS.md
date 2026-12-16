## Verification Defaults

- After every code update, run the default verification set: `npm run lint`, `npm run typecheck`, `npm test`.
- For UI-affecting changes, also run `npm run e2e` or an equivalent live UI smoke check against the current dev server.
- Use Spur sidecars for local runtime checks by default.


## Live PDF upload and OpenAI key smoke test

- For changes to PDF uploads, duplicate detection, extraction, or OpenAI keys, use a fresh browser context against the dev sidecar and run the full flow with a real PDF and the OpenAI API. Use an approved PDF outside the repository when the task supplies one.
- Enter and verify a key through the UI. Use **Update OpenAI API Key** in the menu to replace it, check that a rejected key leaves the current state intact, and verify that uploads resume only after a valid key passes the check. Simulate quota exhaustion if needed, then upload the PDF after recovery and confirm that extracted results appear.
- For upload and hashing changes, also exercise the HTTP sidecar using a non-loopback address. Check that the PDF uploads with SubtleCrypto unavailable and that re-uploading the same PDF is identified as a duplicate.
- Read the local test key from `~/.config/bloodboy/openai-smoke-key` if available. Keep keys and user-supplied PDFs out of the repository and keep them out of logs and shared traces. Report any live flow that could not be verified.


## Pull Requests

- For every change to this repository, open a PR before declaring the task complete.
- Push the task branch to the `fork` remote and open the PR against `ashugaev/bloodboy-biomarkers-tracker:main`. Include the PR link in the final response.
