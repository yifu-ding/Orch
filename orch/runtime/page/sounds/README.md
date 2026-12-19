# Talk notification sounds

Source: https://github.com/microsoft/vscode/tree/main/src/vs/platform/accessibilitySignal/browser/media

Six MP3 sounds from Microsoft VS Code, under the MIT license (see LICENSE.txt). Served locally with no external requests at playback. Converted to mono 24 kHz / 64 kbps.

| Asset | Menu label | Default use | Maximum duration |
| --- | --- | --- | --- |
| responseReceived1 | Digital reply | Worker, Fixer and other incoming replies | 1.4 s |
| warning | Warning pulse | Critic and messages needing an answer | 1.4 s |
| terminalBell | Terminal bell | Manager | 1.4 s |
| error | Low alert | Optional | 0.8 s |
| foldedAreas | Fold sweep | Optional | 0.8 s |
| diffLineInserted | Bright chime | Optional | 0.8 s |

Original three assets downloaded 2026-12-10/11; additional three downloaded 2026-12-11. The added assets have a short fade at the end if trimmed. Sound 06 (taskCompleted) remains excluded.

The Sound button immediately left of Night mode opens the existing dashboard dialog. Every current agent has a separate selector, including numbered Workers and Critics. Selecting a sound auditions it immediately, including while manually muted; selecting Mute stops the audition. There is no Preview button. Save commits both the per-agent choices and Mute all to browser localStorage (orch-agent-sounds and orch-sound-muted). Cancel, Escape and backdrop dismissal discard edits. Existing notifications continue using the saved choices while the dialog is open. Choices follow agent IDs in this browser, and newly added agents use the defaults above. A saved per-agent choice takes precedence over message-type defaults, including requests needing an answer.

The speaker icon is crossed out when globally muted, in Night mode, or when every current agent is individually muted. Otherwise it shows sound waves. Night mode suppresses notifications and auditions; settings can still be edited. Turning Night mode off clears global mute and restores the saved per-agent choices.

Orch notices, outgoing messages and internal messages stay silent. Manager replies stay silent only when their turn inputs are exclusively Orch patrol messages (silence_check, job_no_progress, monitor_check, fixer_check or monitor_report). Per-agent choices cannot override this rule. Replies to users, workers, critics, other Orch events, or mixed inputs remain audible. Side chats use the same per-agent choices. Muted arrivals are consumed without replay. Audio requires a browser user gesture. Each batch plays at most one sound, prioritizing messages needing attention and then the newest audible message.
