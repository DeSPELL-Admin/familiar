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

## Human steps before 2026-12-07 02:00 KST

1. Check the README and FEEDBACK.md on GitHub after the last pull request merges.
2. Record the video from [video-script.md](video-script.md); upload it; put the link in the README and the form.
3. Make the repository public:
   `gh repo edit DeSPELL-Admin/familiar --visibility public --accept-visibility-change-consequences`.
   Check that the README, FEEDBACK.md and `docs/` open without signing in.
4. Submit the ETHGlobal project form (pick the Hedera and Uniswap prizes) from [forms.md](forms.md).
5. Submit the Uniswap Developer Feedback Form with the FEEDBACK.md link.
