# Lessons

Curated memory of the factory, versioned with the project. Each lesson cites its evidence (a PR,
a CI run, a task, or a run folder) and is `active` or `superseded` (with the date). A lesson
that keeps coming back should become a deterministic check: a test, a `factory.policy.json`
rule, or a lint. Proposals may cite the lesson or decision they rely on, for example
"Based on L-002".

Failures are collected automatically as candidates; when the same failure happens in two tasks,
or three times, it becomes a lesson here with its evidence. Managed by `.factory/run lessons`;
edit by hand only to curate.
