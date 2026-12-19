# Development workflow

- Use `/Users/yifuding/LocalFiles/codes/Orch-model-settings-review` for all feature development, fixes, previews, runtime loading, and tests.
- This checkout keeps the full feature set, including changes developed in `/Users/yifuding/LocalFiles/codes/Orch`. Compare and merge changes; do not overwrite newer implementations with older files.
- Reserve `/Users/yifuding/LocalFiles/codes/Orch` for incremental PR preparation. Write selected changes back there only when the user specifies the PR scope and sequence.
- Preserve existing work, running jobs, run records, and agent sessions when reloading a controller.
- The Python environment at `/Users/yifuding/LocalFiles/codes/Orch/.venv` may be reused, but its editable installation points to the PR checkout. Run from this development checkout and explicitly set `PYTHONPATH=/Users/yifuding/LocalFiles/codes/Orch-model-settings-review` when launching controllers or tests with that environment.
- Before restarting a controller, verify its source directory and launch command. After restarting, verify its run ID, members, and served assets.
