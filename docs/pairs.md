# Workers and optional critics

## Why

The single critic in the middle sat between the manager and every worker. As its context filled with all the
workers' reports it became a coordinator and got worse at reviewing. The golden board's rules did not reach it, the
target drifted step by step, and it tended to believe what a worker said about its own work.

## The shape

```
you ── manager ──┬── worker-1    critic-1
                 ├── worker-2    critic-2
                 └── ...
```

- **The manager** holds the goal, the milestones and the golden board, which never goes further down. It splits each
  milestone into tasks, one per worker, and writes each task's rubric, made of checkable items, in its task board
  (`checklist-<N>.md`, a `## Task N: title (worker-1)` section per task). During the day it asks you to confirm the rubrics before assigning work. In night mode it chooses the rubrics and proceeds.
- **A worker** gets one task and its rubric from the manager. It works until every item holds, then reports in a few
  lines: status and the paths of the results. Orch cuts a report longer than 1500 characters (a review longer than
  4000) and tells the manager where the whole reply is (`rounds/rNNN/tNN-<agent>.output.md`). A reply that ends while
  a job is still running is recorded and shown on the dashboard, but it does not wake the manager.
- **A critic** belongs to one worker. The manager asks it to check named files against the rubric; it never sees the
  worker's report and never writes to the worker. It answers PASS or FAIL for each requested item and ends with
  `Verdict: PASS` or `Verdict: FAIL`. Nobody changes files on its behalf.

A worker and its critic exchange nothing directly. Everything goes through the manager, which passes on only the task,
the rubric and the file names.

## Pairing

The manager addresses numbered pairs as `worker-N` and `critic-N`. Deleting a pair closes the gap and tells the manager which names changed. Restoring it from Trash appends it to the team with its saved sessions. Session files and historical messages keep their original identities.

**Add agent** defaults to **Worker with critic**. Choose **Worker only** to skip automatic pairing for every worker in the batch.

Open a critic’s details and select **Delete critic** to move just that critic to Trash. Its worker keeps running. Restore the critic from Trash to rejoin its original worker. If both were deleted separately, restore the worker first.

A worker that has no critic shows **Add critic** on its card. Its own critic comes back from Trash with its saved session; a worker that never had one gets a new critic set up like the first critic. Workers added as **Worker only** stay without one.

Orch matches `critic-<worker>` by name and assigns other configured critics in registry order. Workers added alone skip this matching. A separately deleted critic keeps its place in the order so other pairs stay together. Automatic pairing only fills missing slots for workers that expect a critic. Closing, reopening, deleting or restoring a worker also applies to its attached critic.

## When a task does not pass

The manager does not soften the rubric. After two or three failed rounds it changes the approach: it splits the task,
gives a different method, or adds a hint, and leaves the bar where it is. An item counts as wrong or impossible only
when the worker proves it and the worker's critic confirms that the proof holds (`Proof holds` /
`Proof does not hold`). Only then does the manager bring it to you as a question.

## What changed in Orch

- Routing: worker replies go to the manager (`WORKER_FINAL`, `WORKER_INTERMEDIATE` dropped as silent) and critic
  replies go to the manager (`CRITIC_REPORT`). Critics have no labels; `CriticTell` and `orch tell` are refused.
- Milestones: the manager decides a milestone itself (`<decision>`). The old critic `<done/>` review offer is gone.
- Supervisor, recovery and the monitor report to the manager.
- Reminders: the manager sees a line per worker with its critic's state; critics get only the writing rule.
- Prompts: `manager.md`, `worker.md`, `critic.md` and their protocols were rewritten for the above.
