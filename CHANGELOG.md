# Changelog

## 0.2.0 (2026-11-30)

### Features

* preserve invariants across lifecycle transitions ([72cf2e4](https://github.com/elcharitas/continuant/commit/72cf2e45c486dbc8491954f9597c5e75e0ddd9d4))
* support inferred named queries in concept machines ([c276fa3](https://github.com/elcharitas/continuant/commit/c276fa39c660b0237125b3f7c54c42b4f6449016))
* support idempotent machine commands ([6220699](https://github.com/elcharitas/continuant/commit/6220699322320bb9033b61b53084bac630e01696))
* automate changelogs and npm releases ([b557fc2](https://github.com/elcharitas/continuant/commit/b557fc27b354953d936d2bda07555532b0f94d75))

### Bug Fixes

* enforce state, patch, and idempotency contracts ([77621c1](https://github.com/elcharitas/continuant/commit/77621c105826525dc764c64d8c6aa9a4dac1a160))
* prepare installable packages and infer void query access ([a5ce932](https://github.com/elcharitas/continuant/commit/a5ce932252cf84134c5043ff13e1fce5863b94b8))

### Performance Improvements

* avoid unused observations and redundant context copies ([90b1afa](https://github.com/elcharitas/continuant/commit/90b1afa3f6f88fa67de92768942c3a01700ea1fd))
* reduce query check traversal overhead ([1ea7363](https://github.com/elcharitas/continuant/commit/1ea73630f0c87cf93b97a7066329668c32d534bf))
