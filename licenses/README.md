# Third-party parts

The owner's own work: `crew/` (except `crew/herdr-mod/crew-hq/usage`), `setup/`, `tests/`, `herdr/mods/coordinator`,
`herdr/themes/friday-dark.json`, the skills `engineering-rules` and `ai-engineering-rules`. No licence has been chosen for it.

| Part | From | Licence | Changed here |
|---|---|---|---|
| `herdr/mods/t3-*`, `herdr/layouts/herdr-t3.*` | [JinJieBeWater/herdr-t3](https://github.com/JinJieBeWater/herdr-t3) at c329f3a | Apache-2.0, `JinJieBeWater_herdr-t3.txt`; the NOTICE and LICENSE files inside `t3-chrome` and `t3-files` cover the Pierre and T3 Code icons | no |
| `herdr/layouts/coordinator.json` | based on the herdr-t3 layout | Apache-2.0, same file | yes: coordinator sidebar and Crew HQ blocks |
| `herdr/mods/skillshare` | [runkids/skillshare](https://github.com/runkids/skillshare) v0.38.10 | MIT, `runkids_skillshare.txt` | yes: Usage tab |
| `herdr/mods/skillshare/usage`, `crew/herdr-mod/crew-hq/usage` | [senna-lang/herdr-agent-usage](https://github.com/senna-lang/herdr-agent-usage) | MIT, LICENSE in each folder | yes: Antigravity row, paths |
| `skills/skills/diagnosing-bugs`, `tdd` | [mattpocock/skills](https://github.com/mattpocock/skills) | MIT, `mattpocock_skills.txt` | no |
| `skills/skills/docker-build-strategies`, `docker-compose-patterns` | [docker/skills](https://github.com/docker/skills) | Apache-2.0, `docker_skills.txt` | no |
| `skills/skills/error-analysis`, `validate-evaluator`, `write-judge-prompt` | [hamelsmu/evals-skills](https://github.com/hamelsmu/evals-skills) | MIT, `hamelsmu_evals-skills.txt` | no |
| `skills/skills/security-and-hardening` | [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) | MIT, `addyosmani_agent-skills.txt` | no |
| `skills/skills/skillshare` | [runkids/skillshare](https://github.com/runkids/skillshare) | MIT, `runkids_skillshare.txt` | no |
| `skills/skills/find-skills` | [vercel-labs/skills](https://github.com/vercel-labs/skills) | MIT, `vercel-labs_skills.txt` | no |
| `skills/skills/webapp-testing` | [anthropics/skills](https://github.com/anthropics/skills) | Apache-2.0, LICENSE.txt in the folder | no |

## How stock Herdr mods were told apart

Herdr's `installed.json` lists every file it shipped with a hash. All mods and layouts in that list still had their shipped
content, so they are left out: Herdr installs them itself. The mods that are not in the list are in `herdr/mods`.
`gpui-kit.d.ts` (830 KB in every mod folder) and `jsconfig.json` are written by Herdr and made up most of the original 36 MB.
