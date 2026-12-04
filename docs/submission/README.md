# Submission

| File | What it is |
|---|---|
| [video-script.md](video-script.md) | The demo video script, read by a person |
| [forms.md](forms.md) | Drafts for the ETHGlobal project form and the Uniswap Developer Feedback Form |

## To fill after deploy

Every `TBD after deploy` / `TBD after recording` in these files:

| Where | What |
|---|---|
| README, top table | Demo video link, live app link |
| README, "Screens" | Four screenshots: create a vault, agent meeting, signature card, ledger |
| README, "Where Hedera is used" | An agent move transaction on Hedera Testnet (HashScan link) |
| README, "Deployments" | Per chain: PoolManager (Hedera), factory, hook, pool id, demo vault, ERC-8004 on Unichain Sepolia, an agent move, an owner-signed move, a hook revert |
| FEEDBACK.md, point 6 | The result of deploying v4 on Hedera Testnet |
| forms.md | Demo video, live demo, the Hedera example transaction |

## ETHGlobal rules to meet

| Rule | What it means for us | Check |
|---|---|---|
| Public GitHub repository | Judges read the code by hand | The repository opens without signing in; README, FEEDBACK.md and `docs/` render |
| Commit often, no single large commit | Judges look at how the code grew | `main` has one squash commit per pull request merged through #14 (#1, #2, #4–#14), with each pull request's own commits on its page; from then on pull requests merge with merge commits. The README's "How it was built" links the list |
| Finalists need a live deployment | A video, the repository or slides do not count; anyone with the link must reach it | The live app link opens in a private window with no login, shows the demo vaults on both chains, and stays up through judging |
| Demo video uploaded to ETHGlobal.com | The file goes up with the submission | 2–4 minutes, 720p or higher, voice only (no music, no text-to-speech or AI voice), no speed-up |
| Every form field filled | The rules ask for all of them | Every field in [forms.md](forms.md) has a value, including video and live demo |

## Human steps before 2026-12-07 02:00 KST

1. **Live deployment.** Web app and server on the VM behind Caddy (README "Deploy to the VM"), reachable over
   HTTPS by anyone with the link. Point the DNS name at the VM and set `SITE_ADDRESS` there. Open
   the live app link in a private window: the demo vaults load with no login. Put the link in the README top table
   and the form.
2. **Fill the deploy items** above (addresses, transactions, screenshots) and check the README and FEEDBACK.md on
   GitHub after the last pull request merges.
3. **Record the video** from [video-script.md](video-script.md): English, the person's own voice, no music, 720p or
   higher, 2–4 minutes, no speed-up (cuts are fine). Upload it on ETHGlobal.com with the project; put the link in the
   README.
4. **Make the repository public:**
   `gh repo edit DeSPELL-Admin/familiar --visibility public --accept-visibility-change-consequences`.
   Check in a private window that the README, FEEDBACK.md, `docs/` and the pull request list open without signing in.
5. **Submit the ETHGlobal project form** (pick the Hedera and Uniswap prizes) from [forms.md](forms.md). Check that
   every field is filled, including the live demo and the video.
6. **Submit the Uniswap Developer Feedback Form** with the FEEDBACK.md link.

### Last check before pressing submit

- [ ] Live app link opens in a private window, no login, both chains' demo vaults load
- [ ] Video on ETHGlobal.com: 2–4 min, 720p or higher, voice only, no music, 30× caption shown
- [ ] Repository public; README, FEEDBACK.md, `docs/` and pull requests open without signing in
- [ ] No `TBD` left in README.md, FEEDBACK.md or [forms.md](forms.md) (`grep -rn TBD README.md FEEDBACK.md docs/submission/forms.md`)
- [ ] Every ETHGlobal form field filled; Hedera and Uniswap prizes picked
- [ ] Uniswap Developer Feedback Form submitted
