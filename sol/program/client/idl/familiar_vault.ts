/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/familiar_vault.json`.
 */
export type FamiliarVault = {
  address: "9bA449bDoGxDN1AV4H9bRXmvtoAAAStYtjwK3CdnQG8y";
  metadata: {
    name: "familiarVault";
    version: "0.1.0";
    spec: "0.1.0";
    description: "Familiar vault: an agent manages an Orca Whirlpool position and idle SOL within per-job tier limits; funds only ever go to the owner.";
  };
  instructions: [
    {
      name: "closePosition";
      docs: ["Owner or agent: takes the position's liquidity and fees into the vault and closes it."];
      discriminator: [123, 134, 81, 0, 49, 68, 98, 98];
      accounts: [
        {
          name: "authority";
          signer: true;
        },
        {
          name: "vault";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [118, 97, 117, 108, 116];
              },
              {
                kind: "account";
                path: "vault.owner";
                account: "vault";
              },
              {
                kind: "account";
                path: "vault.whirlpool";
                account: "vault";
              },
            ];
          };
        },
        {
          name: "whirlpool";
          writable: true;
        },
        {
          name: "position";
          writable: true;
        },
        {
          name: "positionMint";
          writable: true;
        },
        {
          name: "positionTokenAccount";
          writable: true;
        },
        {
          name: "vaultTokenA";
          writable: true;
        },
        {
          name: "vaultTokenB";
          writable: true;
        },
        {
          name: "tokenVaultA";
          writable: true;
        },
        {
          name: "tokenVaultB";
          writable: true;
        },
        {
          name: "tickArrayLower";
          writable: true;
        },
        {
          name: "tickArrayUpper";
          writable: true;
        },
        {
          name: "positionFunder";
          writable: true;
        },
        {
          name: "whirlpoolProgram";
        },
        {
          name: "tokenProgram";
          address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
        },
      ];
      args: [
        {
          name: "tokenMinA";
          type: "u64";
        },
        {
          name: "tokenMinB";
          type: "u64";
        },
        {
          name: "reference";
          type: {
            option: {
              defined: {
                name: "reference";
              };
            };
          };
        },
      ];
    },
    {
      name: "createVault";
      docs: [
        "Owner: creates the vault for one Orca pool, with the agent's key and each job's cap and cooldowns. Every",
        "tier starts at 0.",
      ];
      discriminator: [29, 237, 247, 208, 193, 82, 54, 135];
      accounts: [
        {
          name: "owner";
          writable: true;
          signer: true;
        },
        {
          name: "whirlpool";
        },
        {
          name: "mintA";
        },
        {
          name: "mintB";
        },
        {
          name: "vault";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [118, 97, 117, 108, 116];
              },
              {
                kind: "account";
                path: "owner";
              },
              {
                kind: "account";
                path: "whirlpool";
              },
            ];
          };
        },
        {
          name: "solVault";
          pda: {
            seeds: [
              {
                kind: "const";
                value: [115, 111, 108];
              },
              {
                kind: "account";
                path: "vault";
              },
            ];
          };
        },
        {
          name: "vaultTokenA";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "account";
                path: "vault";
              },
              {
                kind: "account";
                path: "tokenProgram";
              },
              {
                kind: "account";
                path: "mintA";
              },
            ];
            program: {
              kind: "const";
              value: [
                140,
                151,
                37,
                143,
                78,
                36,
                137,
                241,
                187,
                61,
                16,
                41,
                20,
                142,
                13,
                131,
                11,
                90,
                19,
                153,
                218,
                255,
                16,
                132,
                4,
                142,
                123,
                216,
                219,
                233,
                248,
                89,
              ];
            };
          };
        },
        {
          name: "vaultTokenB";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "account";
                path: "vault";
              },
              {
                kind: "account";
                path: "tokenProgram";
              },
              {
                kind: "account";
                path: "mintB";
              },
            ];
            program: {
              kind: "const";
              value: [
                140,
                151,
                37,
                143,
                78,
                36,
                137,
                241,
                187,
                61,
                16,
                41,
                20,
                142,
                13,
                131,
                11,
                90,
                19,
                153,
                218,
                255,
                16,
                132,
                4,
                142,
                123,
                216,
                219,
                233,
                248,
                89,
              ];
            };
          };
        },
        {
          name: "tokenProgram";
          address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
        },
        {
          name: "associatedTokenProgram";
          address: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
        },
        {
          name: "systemProgram";
          address: "11111111111111111111111111111111";
        },
      ];
      args: [
        {
          name: "settings";
          type: {
            defined: {
              name: "vaultSettings";
            };
          };
        },
      ];
    },
    {
      name: "deposit";
      docs: ["Owner: moves tokens into the vault's token A, token B or LST account."];
      discriminator: [242, 35, 198, 137, 82, 225, 242, 182];
      accounts: [
        {
          name: "owner";
          signer: true;
          relations: ["vault"];
        },
        {
          name: "vault";
          pda: {
            seeds: [
              {
                kind: "const";
                value: [118, 97, 117, 108, 116];
              },
              {
                kind: "account";
                path: "vault.owner";
                account: "vault";
              },
              {
                kind: "account";
                path: "vault.whirlpool";
                account: "vault";
              },
            ];
          };
        },
        {
          name: "from";
          writable: true;
        },
        {
          name: "to";
          docs: ["The vault's token A, token B or LST account."];
          writable: true;
        },
        {
          name: "tokenProgram";
          address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
        },
      ];
      args: [
        {
          name: "amount";
          type: "u64";
        },
      ];
    },
    {
      name: "increaseLiquidity";
      docs: ["Owner or agent: adds liquidity to the vault's position in the same range."];
      discriminator: [46, 156, 243, 118, 13, 205, 251, 178];
      accounts: [
        {
          name: "authority";
          signer: true;
        },
        {
          name: "vault";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [118, 97, 117, 108, 116];
              },
              {
                kind: "account";
                path: "vault.owner";
                account: "vault";
              },
              {
                kind: "account";
                path: "vault.whirlpool";
                account: "vault";
              },
            ];
          };
        },
        {
          name: "whirlpool";
          writable: true;
        },
        {
          name: "position";
          writable: true;
        },
        {
          name: "positionTokenAccount";
        },
        {
          name: "vaultTokenA";
          writable: true;
        },
        {
          name: "vaultTokenB";
          writable: true;
        },
        {
          name: "tokenVaultA";
          writable: true;
        },
        {
          name: "tokenVaultB";
          writable: true;
        },
        {
          name: "tickArrayLower";
          writable: true;
        },
        {
          name: "tickArrayUpper";
          writable: true;
        },
        {
          name: "whirlpoolProgram";
        },
        {
          name: "tokenProgram";
          address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
        },
      ];
      args: [
        {
          name: "liquidity";
          type: "u128";
        },
        {
          name: "tokenMaxA";
          type: "u64";
        },
        {
          name: "tokenMaxB";
          type: "u64";
        },
        {
          name: "reference";
          type: {
            option: {
              defined: {
                name: "reference";
              };
            };
          };
        },
      ];
    },
    {
      name: "openPosition";
      docs: [
        "Owner or agent: opens an Orca position held by the vault and adds liquidity. The agent keeps the last",
        "range's width and shifts it within the LP tier.",
      ];
      discriminator: [135, 128, 47, 77, 15, 152, 240, 49];
      accounts: [
        {
          name: "authority";
          docs: ["The owner or the agent. Pays the position's rent and gets it back when the position closes."];
          writable: true;
          signer: true;
        },
        {
          name: "vault";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [118, 97, 117, 108, 116];
              },
              {
                kind: "account";
                path: "vault.owner";
                account: "vault";
              },
              {
                kind: "account";
                path: "vault.whirlpool";
                account: "vault";
              },
            ];
          };
        },
        {
          name: "whirlpool";
          writable: true;
        },
        {
          name: "position";
          writable: true;
        },
        {
          name: "positionMint";
          docs: ["A fresh keypair for the position NFT."];
          writable: true;
          signer: true;
        },
        {
          name: "positionTokenAccount";
          writable: true;
        },
        {
          name: "vaultTokenA";
          writable: true;
        },
        {
          name: "vaultTokenB";
          writable: true;
        },
        {
          name: "tokenVaultA";
          writable: true;
        },
        {
          name: "tokenVaultB";
          writable: true;
        },
        {
          name: "tickArrayLower";
          writable: true;
        },
        {
          name: "tickArrayUpper";
          writable: true;
        },
        {
          name: "whirlpoolProgram";
        },
        {
          name: "tokenProgram";
          address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
        },
        {
          name: "systemProgram";
          address: "11111111111111111111111111111111";
        },
        {
          name: "rent";
          address: "SysvarRent111111111111111111111111111111111";
        },
        {
          name: "associatedTokenProgram";
          address: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
        },
      ];
      args: [
        {
          name: "tickLower";
          type: "i32";
        },
        {
          name: "tickUpper";
          type: "i32";
        },
        {
          name: "liquidity";
          type: "u128";
        },
        {
          name: "tokenMaxA";
          type: "u64";
        },
        {
          name: "tokenMaxB";
          type: "u64";
        },
        {
          name: "reference";
          type: {
            option: {
              defined: {
                name: "reference";
              };
            };
          };
        },
      ];
    },
    {
      name: "setAgent";
      docs: ["Owner: replaces the agent's key."];
      discriminator: [154, 74, 121, 91, 137, 19, 101, 166];
      accounts: [
        {
          name: "owner";
          signer: true;
          relations: ["vault"];
        },
        {
          name: "vault";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [118, 97, 117, 108, 116];
              },
              {
                kind: "account";
                path: "vault.owner";
                account: "vault";
              },
              {
                kind: "account";
                path: "vault.whirlpool";
                account: "vault";
              },
            ];
          };
        },
      ];
      args: [
        {
          name: "agent";
          type: "pubkey";
        },
      ];
    },
    {
      name: "setCap";
      docs: ["Owner raises or lowers a cap; the agent only lowers. A lower cap pulls the tier down."];
      discriminator: [209, 207, 121, 129, 115, 39, 220, 4];
      accounts: [
        {
          name: "authority";
          docs: ["The owner or the agent."];
          signer: true;
        },
        {
          name: "vault";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [118, 97, 117, 108, 116];
              },
              {
                kind: "account";
                path: "vault.owner";
                account: "vault";
              },
              {
                kind: "account";
                path: "vault.whirlpool";
                account: "vault";
              },
            ];
          };
        },
      ];
      args: [
        {
          name: "job";
          type: {
            defined: {
              name: "job";
            };
          };
        },
        {
          name: "cap";
          type: "u8";
        },
      ];
    },
    {
      name: "setPaused";
      docs: ["Owner pauses or resumes the agent; the agent can only pause."];
      discriminator: [91, 60, 125, 192, 176, 225, 166, 218];
      accounts: [
        {
          name: "authority";
          docs: ["The owner or the agent."];
          signer: true;
        },
        {
          name: "vault";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [118, 97, 117, 108, 116];
              },
              {
                kind: "account";
                path: "vault.owner";
                account: "vault";
              },
              {
                kind: "account";
                path: "vault.whirlpool";
                account: "vault";
              },
            ];
          };
        },
      ];
      args: [
        {
          name: "paused";
          type: "bool";
        },
      ];
    },
    {
      name: "setStakePool";
      docs: ["Owner: picks the stake pool for idle SOL (the pool must have a SOL side)."];
      discriminator: [245, 211, 90, 23, 121, 135, 168, 217];
      accounts: [
        {
          name: "owner";
          writable: true;
          signer: true;
          relations: ["vault"];
        },
        {
          name: "vault";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [118, 97, 117, 108, 116];
              },
              {
                kind: "account";
                path: "vault.owner";
                account: "vault";
              },
              {
                kind: "account";
                path: "vault.whirlpool";
                account: "vault";
              },
            ];
          };
        },
        {
          name: "stakePool";
        },
        {
          name: "poolMint";
        },
        {
          name: "vaultLst";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "account";
                path: "vault";
              },
              {
                kind: "account";
                path: "tokenProgram";
              },
              {
                kind: "account";
                path: "poolMint";
              },
            ];
            program: {
              kind: "const";
              value: [
                140,
                151,
                37,
                143,
                78,
                36,
                137,
                241,
                187,
                61,
                16,
                41,
                20,
                142,
                13,
                131,
                11,
                90,
                19,
                153,
                218,
                255,
                16,
                132,
                4,
                142,
                123,
                216,
                219,
                233,
                248,
                89,
              ];
            };
          };
        },
        {
          name: "tokenProgram";
          address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
        },
        {
          name: "associatedTokenProgram";
          address: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
        },
        {
          name: "systemProgram";
          address: "11111111111111111111111111111111";
        },
      ];
      args: [];
    },
    {
      name: "setTier";
      docs: ["Agent: lowers a tier, or raises it one step up to the cap. Owner: any tier."];
      discriminator: [197, 250, 253, 88, 170, 70, 237, 66];
      accounts: [
        {
          name: "authority";
          docs: ["The owner or the agent."];
          signer: true;
        },
        {
          name: "vault";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [118, 97, 117, 108, 116];
              },
              {
                kind: "account";
                path: "vault.owner";
                account: "vault";
              },
              {
                kind: "account";
                path: "vault.whirlpool";
                account: "vault";
              },
            ];
          };
        },
      ];
      args: [
        {
          name: "job";
          type: {
            defined: {
              name: "job";
            };
          };
        },
        {
          name: "tier";
          type: "u8";
        },
      ];
    },
    {
      name: "stake";
      docs: ["Owner or agent: stakes idle wSOL into the stake pool."];
      discriminator: [206, 176, 202, 18, 200, 209, 179, 108];
      accounts: [
        {
          name: "authority";
          docs: [
            "The owner or the agent. Lends the temporary account's rent and gets it back in the same instruction.",
          ];
          writable: true;
          signer: true;
        },
        {
          name: "vault";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [118, 97, 117, 108, 116];
              },
              {
                kind: "account";
                path: "vault.owner";
                account: "vault";
              },
              {
                kind: "account";
                path: "vault.whirlpool";
                account: "vault";
              },
            ];
          };
        },
        {
          name: "whirlpool";
        },
        {
          name: "vaultTokenA";
          writable: true;
        },
        {
          name: "vaultTokenB";
          writable: true;
        },
        {
          name: "stage";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [115, 116, 97, 103, 101];
              },
              {
                kind: "account";
                path: "vault";
              },
            ];
          };
        },
        {
          name: "solVault";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [115, 111, 108];
              },
              {
                kind: "account";
                path: "vault";
              },
            ];
          };
        },
        {
          name: "nativeMint";
          address: "So11111111111111111111111111111111111111112";
        },
        {
          name: "stakePool";
          writable: true;
        },
        {
          name: "stakePoolWithdrawAuthority";
        },
        {
          name: "reserveStake";
          writable: true;
        },
        {
          name: "managerFeeAccount";
          writable: true;
        },
        {
          name: "poolMint";
          writable: true;
        },
        {
          name: "vaultLst";
          docs: ["The vault's LST account; it also takes the referral fee."];
          writable: true;
        },
        {
          name: "stakePoolProgram";
        },
        {
          name: "tokenProgram";
          address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
        },
        {
          name: "systemProgram";
          address: "11111111111111111111111111111111";
        },
        {
          name: "position";
          optional: true;
        },
      ];
      args: [
        {
          name: "lamports";
          type: "u64";
        },
        {
          name: "minPoolTokens";
          type: "u64";
        },
        {
          name: "reference";
          type: {
            option: {
              defined: {
                name: "reference";
              };
            };
          };
        },
      ];
    },
    {
      name: "swap";
      docs: [
        "Owner or agent: swaps between the vault's two tokens in its pool (exact input), for the LP move or a",
        "rebalance.",
      ];
      discriminator: [248, 198, 158, 145, 225, 117, 135, 200];
      accounts: [
        {
          name: "authority";
          signer: true;
        },
        {
          name: "vault";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [118, 97, 117, 108, 116];
              },
              {
                kind: "account";
                path: "vault.owner";
                account: "vault";
              },
              {
                kind: "account";
                path: "vault.whirlpool";
                account: "vault";
              },
            ];
          };
        },
        {
          name: "whirlpool";
          writable: true;
        },
        {
          name: "vaultTokenA";
          writable: true;
        },
        {
          name: "vaultTokenB";
          writable: true;
        },
        {
          name: "tokenVaultA";
          writable: true;
        },
        {
          name: "tokenVaultB";
          writable: true;
        },
        {
          name: "tickArray0";
          writable: true;
        },
        {
          name: "tickArray1";
          writable: true;
        },
        {
          name: "tickArray2";
          writable: true;
        },
        {
          name: "oracle";
          writable: true;
        },
        {
          name: "whirlpoolProgram";
        },
        {
          name: "tokenProgram";
          address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
        },
        {
          name: "position";
          optional: true;
        },
        {
          name: "vaultLst";
          docs: ["Optional, for valuing the vault: its LST account, with `stake_pool`."];
          optional: true;
        },
        {
          name: "stakePool";
          optional: true;
        },
      ];
      args: [
        {
          name: "amount";
          type: "u64";
        },
        {
          name: "otherAmountThreshold";
          type: "u64";
        },
        {
          name: "sqrtPriceLimit";
          type: "u128";
        },
        {
          name: "aToB";
          type: "bool";
        },
        {
          name: "job";
          type: {
            defined: {
              name: "job";
            };
          };
        },
        {
          name: "reference";
          type: {
            option: {
              defined: {
                name: "reference";
              };
            };
          };
        },
      ];
    },
    {
      name: "unstake";
      docs: ["Owner or agent: takes SOL back out of the stake pool into the vault's wSOL."];
      discriminator: [90, 95, 107, 42, 205, 124, 50, 225];
      accounts: [
        {
          name: "authority";
          signer: true;
        },
        {
          name: "vault";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [118, 97, 117, 108, 116];
              },
              {
                kind: "account";
                path: "vault.owner";
                account: "vault";
              },
              {
                kind: "account";
                path: "vault.whirlpool";
                account: "vault";
              },
            ];
          };
        },
        {
          name: "whirlpool";
        },
        {
          name: "vaultTokenA";
          writable: true;
        },
        {
          name: "vaultTokenB";
          writable: true;
        },
        {
          name: "solVault";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [115, 111, 108];
              },
              {
                kind: "account";
                path: "vault";
              },
            ];
          };
        },
        {
          name: "stakePool";
          writable: true;
        },
        {
          name: "stakePoolWithdrawAuthority";
        },
        {
          name: "reserveStake";
          writable: true;
        },
        {
          name: "managerFeeAccount";
          writable: true;
        },
        {
          name: "poolMint";
          writable: true;
        },
        {
          name: "vaultLst";
          writable: true;
        },
        {
          name: "clock";
          address: "SysvarC1ock11111111111111111111111111111111";
        },
        {
          name: "stakeHistory";
          address: "SysvarStakeHistory1111111111111111111111111";
        },
        {
          name: "stakeProgram";
          address: "Stake11111111111111111111111111111111111111";
        },
        {
          name: "stakePoolProgram";
        },
        {
          name: "tokenProgram";
          address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
        },
        {
          name: "systemProgram";
          address: "11111111111111111111111111111111";
        },
        {
          name: "position";
          optional: true;
        },
      ];
      args: [
        {
          name: "poolTokens";
          type: "u64";
        },
        {
          name: "minLamports";
          type: "u64";
        },
        {
          name: "reference";
          type: {
            option: {
              defined: {
                name: "reference";
              };
            };
          };
        },
      ];
    },
    {
      name: "updateLimits";
      docs: ["Owner: cooldowns per job and tier, and the reference price's age and deviation limits."];
      discriminator: [89, 37, 137, 60, 75, 70, 48, 194];
      accounts: [
        {
          name: "owner";
          signer: true;
          relations: ["vault"];
        },
        {
          name: "vault";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [118, 97, 117, 108, 116];
              },
              {
                kind: "account";
                path: "vault.owner";
                account: "vault";
              },
              {
                kind: "account";
                path: "vault.whirlpool";
                account: "vault";
              },
            ];
          };
        },
      ];
      args: [
        {
          name: "cooldowns";
          type: {
            array: [
              {
                array: ["u32", 3];
              },
              4,
            ];
          };
        },
        {
          name: "maxReferenceAgeSecs";
          type: "u32";
        },
        {
          name: "maxReferenceDeviationBps";
          type: "u16";
        },
      ];
    },
    {
      name: "withdraw";
      docs: [
        "Owner: moves tokens out of any vault token account to an account the owner owns, and sweeps stray lamports.",
      ];
      discriminator: [183, 18, 70, 156, 148, 109, 161, 34];
      accounts: [
        {
          name: "owner";
          writable: true;
          signer: true;
          relations: ["vault"];
        },
        {
          name: "vault";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [118, 97, 117, 108, 116];
              },
              {
                kind: "account";
                path: "vault.owner";
                account: "vault";
              },
              {
                kind: "account";
                path: "vault.whirlpool";
                account: "vault";
              },
            ];
          };
        },
        {
          name: "solVault";
          writable: true;
          pda: {
            seeds: [
              {
                kind: "const";
                value: [115, 111, 108];
              },
              {
                kind: "account";
                path: "vault";
              },
            ];
          };
        },
        {
          name: "from";
          docs: ["Any token account the vault owns: token A, token B, the LST or the position NFT."];
          writable: true;
        },
        {
          name: "to";
          docs: ["Funds leave the vault only to an account the owner owns."];
          writable: true;
        },
        {
          name: "tokenProgram";
          address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
        },
        {
          name: "systemProgram";
          address: "11111111111111111111111111111111";
        },
      ];
      args: [
        {
          name: "amount";
          type: "u64";
        },
      ];
    },
  ];
  accounts: [
    {
      name: "vault";
      discriminator: [211, 8, 232, 43, 2, 152, 117, 119];
    },
  ];
  events: [
    {
      name: "agentChanged";
      discriminator: [248, 6, 169, 87, 197, 255, 16, 191];
    },
    {
      name: "capChanged";
      discriminator: [59, 142, 65, 41, 18, 245, 114, 162];
    },
    {
      name: "deposited";
      discriminator: [111, 141, 26, 45, 161, 35, 100, 57];
    },
    {
      name: "limitsChanged";
      discriminator: [124, 11, 98, 161, 150, 103, 33, 110];
    },
    {
      name: "liquidityAdded";
      discriminator: [154, 26, 221, 108, 238, 64, 217, 161];
    },
    {
      name: "pausedChanged";
      discriminator: [12, 10, 153, 247, 60, 115, 137, 69];
    },
    {
      name: "positionClosed";
      discriminator: [157, 163, 227, 228, 13, 97, 138, 121];
    },
    {
      name: "positionOpened";
      discriminator: [237, 175, 243, 230, 147, 117, 101, 121];
    },
    {
      name: "stakePoolSet";
      discriminator: [6, 180, 197, 220, 156, 64, 235, 217];
    },
    {
      name: "staked";
      discriminator: [11, 146, 45, 205, 230, 58, 213, 240];
    },
    {
      name: "swapped";
      discriminator: [217, 52, 52, 83, 147, 135, 96, 109];
    },
    {
      name: "tierChanged";
      discriminator: [126, 9, 150, 127, 199, 123, 136, 1];
    },
    {
      name: "unstaked";
      discriminator: [27, 179, 156, 215, 47, 71, 195, 7];
    },
    {
      name: "vaultCreated";
      discriminator: [117, 25, 120, 254, 75, 236, 78, 115];
    },
    {
      name: "withdrawn";
      discriminator: [20, 89, 223, 198, 194, 124, 219, 13];
    },
  ];
  errors: [
    {
      code: 6000;
      name: "overTierLimit";
      msg: "Over the tier limit for this job; the owner must sign";
    },
    {
      code: 6001;
      name: "cooldownActive";
      msg: "The job's cooldown has not ended";
    },
    {
      code: 6002;
      name: "programNotAllowed";
      msg: "The vault only calls Orca Whirlpool and SPL Stake Pool";
    },
    {
      code: 6003;
      name: "staleReference";
      msg: "The reference price is too old (or missing); the owner must sign";
    },
    {
      code: 6004;
      name: "widthNeedsOwner";
      msg: "Changing the range width needs the owner";
    },
    {
      code: 6005;
      name: "referenceMismatch";
      msg: "The pool price is too far from the reference price";
    },
    {
      code: 6006;
      name: "unauthorized";
      msg: "Signer is neither the vault owner nor its agent";
    },
    {
      code: 6007;
      name: "ownerOnly";
      msg: "Only the vault owner can do this";
    },
    {
      code: 6008;
      name: "agentPaused";
      msg: "The owner paused the agent";
    },
    {
      code: 6009;
      name: "invalidTier";
      msg: "Tiers run from 0 to 3";
    },
    {
      code: 6010;
      name: "tierRaiseNotAllowed";
      msg: "The agent raises a tier one step at a time, up to the owner's cap";
    },
    {
      code: 6011;
      name: "capRaiseNeedsOwner";
      msg: "Only the owner raises a cap";
    },
    {
      code: 6012;
      name: "invalidJob";
      msg: "This job cannot do that";
    },
    {
      code: 6013;
      name: "invalidSettings";
      msg: "Setting out of range";
    },
    {
      code: 6014;
      name: "positionAlreadyOpen";
      msg: "The vault already holds a position; close it first";
    },
    {
      code: 6015;
      name: "noOpenPosition";
      msg: "The vault holds no position";
    },
    {
      code: 6016;
      name: "wrongPosition";
      msg: "Not the vault's position";
    },
    {
      code: 6017;
      name: "wrongPool";
      msg: "Not the vault's pool";
    },
    {
      code: 6018;
      name: "wrongTokenAccount";
      msg: "Not the vault's token account";
    },
    {
      code: 6019;
      name: "notSolPool";
      msg: "The pool has no SOL side";
    },
    {
      code: 6020;
      name: "stakePoolNotSet";
      msg: "The vault has no stake pool";
    },
    {
      code: 6021;
      name: "slippageExceeded";
      msg: "Received less than the minimum";
    },
    {
      code: 6022;
      name: "mathOverflow";
      msg: "Math overflow";
    },
    {
      code: 6023;
      name: "lpSwapOutsideMove";
      msg: "An LP swap runs once per range move, between closing the old position and opening the new one";
    },
  ];
  types: [
    {
      name: "actor";
      docs: ["Who signed an action."];
      type: {
        kind: "enum";
        variants: [
          {
            name: "owner";
          },
          {
            name: "agent";
          },
        ];
      };
    },
    {
      name: "agentChanged";
      type: {
        kind: "struct";
        fields: [
          {
            name: "vault";
            type: "pubkey";
          },
          {
            name: "from";
            type: "pubkey";
          },
          {
            name: "to";
            type: "pubkey";
          },
        ];
      };
    },
    {
      name: "capChanged";
      type: {
        kind: "struct";
        fields: [
          {
            name: "vault";
            type: "pubkey";
          },
          {
            name: "job";
            type: {
              defined: {
                name: "job";
              };
            };
          },
          {
            name: "from";
            type: "u8";
          },
          {
            name: "to";
            type: "u8";
          },
          {
            name: "by";
            type: {
              defined: {
                name: "actor";
              };
            };
          },
        ];
      };
    },
    {
      name: "deposited";
      type: {
        kind: "struct";
        fields: [
          {
            name: "vault";
            type: "pubkey";
          },
          {
            name: "mint";
            type: "pubkey";
          },
          {
            name: "amount";
            type: "u64";
          },
        ];
      };
    },
    {
      name: "job";
      docs: ["The vault's jobs. Each has its own tier, cap and cooldown."];
      type: {
        kind: "enum";
        variants: [
          {
            name: "lp";
          },
          {
            name: "rebalance";
          },
          {
            name: "hedge";
          },
          {
            name: "lst";
          },
        ];
      };
    },
    {
      name: "jobState";
      type: {
        kind: "struct";
        fields: [
          {
            name: "tier";
            docs: [
              "Current tier, 0 to 3. Every job starts at 0: nothing alone until the record or the owner raises it.",
            ];
            type: "u8";
          },
          {
            name: "cap";
            docs: ["Highest tier the agent may raise the job to. The owner may set the tier above it."];
            type: "u8";
          },
          {
            name: "cooldowns";
            docs: ["Cooldown in seconds after the job's last action, at tiers 1, 2 and 3."];
            type: {
              array: ["u32", 3];
            };
          },
          {
            name: "lastActionAt";
            docs: ["Unix time of the job's last action (0: none yet)."];
            type: "i64";
          },
        ];
      };
    },
    {
      name: "limitsChanged";
      type: {
        kind: "struct";
        fields: [
          {
            name: "vault";
            type: "pubkey";
          },
          {
            name: "cooldowns";
            type: {
              array: [
                {
                  array: ["u32", 3];
                },
                4,
              ];
            };
          },
          {
            name: "maxReferenceAgeSecs";
            type: "u32";
          },
          {
            name: "maxReferenceDeviationBps";
            type: "u16";
          },
        ];
      };
    },
    {
      name: "liquidityAdded";
      type: {
        kind: "struct";
        fields: [
          {
            name: "vault";
            type: "pubkey";
          },
          {
            name: "positionMint";
            type: "pubkey";
          },
          {
            name: "liquidity";
            type: "u128";
          },
          {
            name: "amountA";
            docs: ["Tokens the vault put in."];
            type: "u64";
          },
          {
            name: "amountB";
            type: "u64";
          },
          {
            name: "by";
            type: {
              defined: {
                name: "actor";
              };
            };
          },
        ];
      };
    },
    {
      name: "pausedChanged";
      type: {
        kind: "struct";
        fields: [
          {
            name: "vault";
            type: "pubkey";
          },
          {
            name: "paused";
            type: "bool";
          },
          {
            name: "by";
            type: {
              defined: {
                name: "actor";
              };
            };
          },
        ];
      };
    },
    {
      name: "positionClosed";
      type: {
        kind: "struct";
        fields: [
          {
            name: "vault";
            type: "pubkey";
          },
          {
            name: "positionMint";
            type: "pubkey";
          },
          {
            name: "amountA";
            type: "u64";
          },
          {
            name: "amountB";
            type: "u64";
          },
          {
            name: "by";
            type: {
              defined: {
                name: "actor";
              };
            };
          },
        ];
      };
    },
    {
      name: "positionOpened";
      type: {
        kind: "struct";
        fields: [
          {
            name: "vault";
            type: "pubkey";
          },
          {
            name: "positionMint";
            type: "pubkey";
          },
          {
            name: "tickLower";
            type: "i32";
          },
          {
            name: "tickUpper";
            type: "i32";
          },
          {
            name: "liquidity";
            type: "u128";
          },
          {
            name: "amountA";
            docs: ["Tokens the vault put in."];
            type: "u64";
          },
          {
            name: "amountB";
            type: "u64";
          },
          {
            name: "by";
            type: {
              defined: {
                name: "actor";
              };
            };
          },
        ];
      };
    },
    {
      name: "reference";
      docs: [
        "A reference price the executor read off-chain (CoinGecko), in the pool's own unit: the square root of",
        "token B per token A in raw units, Q64.64, like `Whirlpool.sqrt_price`. There is no oracle; the program checks",
        "that the reference is recent and that the pool price agrees with it.",
      ];
      type: {
        kind: "struct";
        fields: [
          {
            name: "sqrtPriceX64";
            type: "u128";
          },
          {
            name: "observedAt";
            docs: ["Unix time the price was observed (CoinGecko `last_updated_at`)."];
            type: "i64";
          },
        ];
      };
    },
    {
      name: "stakePoolSet";
      type: {
        kind: "struct";
        fields: [
          {
            name: "vault";
            type: "pubkey";
          },
          {
            name: "stakePool";
            type: "pubkey";
          },
          {
            name: "lstMint";
            type: "pubkey";
          },
        ];
      };
    },
    {
      name: "staked";
      type: {
        kind: "struct";
        fields: [
          {
            name: "vault";
            type: "pubkey";
          },
          {
            name: "lamports";
            type: "u64";
          },
          {
            name: "poolTokens";
            type: "u64";
          },
          {
            name: "by";
            type: {
              defined: {
                name: "actor";
              };
            };
          },
        ];
      };
    },
    {
      name: "swapped";
      type: {
        kind: "struct";
        fields: [
          {
            name: "vault";
            type: "pubkey";
          },
          {
            name: "job";
            type: {
              defined: {
                name: "job";
              };
            };
          },
          {
            name: "aToB";
            type: "bool";
          },
          {
            name: "amountIn";
            type: "u64";
          },
          {
            name: "amountOut";
            type: "u64";
          },
          {
            name: "valueIn";
            docs: [
              "Value of the input in token B raw units and the vault's value, at the pool price (agent only, else 0).",
            ];
            type: "u128";
          },
          {
            name: "vaultValue";
            type: "u128";
          },
          {
            name: "by";
            type: {
              defined: {
                name: "actor";
              };
            };
          },
        ];
      };
    },
    {
      name: "tierChanged";
      type: {
        kind: "struct";
        fields: [
          {
            name: "vault";
            type: "pubkey";
          },
          {
            name: "job";
            type: {
              defined: {
                name: "job";
              };
            };
          },
          {
            name: "from";
            type: "u8";
          },
          {
            name: "to";
            type: "u8";
          },
          {
            name: "by";
            type: {
              defined: {
                name: "actor";
              };
            };
          },
        ];
      };
    },
    {
      name: "unstaked";
      type: {
        kind: "struct";
        fields: [
          {
            name: "vault";
            type: "pubkey";
          },
          {
            name: "poolTokens";
            type: "u64";
          },
          {
            name: "lamports";
            type: "u64";
          },
          {
            name: "by";
            type: {
              defined: {
                name: "actor";
              };
            };
          },
        ];
      };
    },
    {
      name: "vault";
      type: {
        kind: "struct";
        fields: [
          {
            name: "owner";
            type: "pubkey";
          },
          {
            name: "agent";
            docs: ["The agent's key: it pays fees and signs actions within the limits. It can never withdraw."];
            type: "pubkey";
          },
          {
            name: "whirlpool";
            type: "pubkey";
          },
          {
            name: "mintA";
            type: "pubkey";
          },
          {
            name: "mintB";
            type: "pubkey";
          },
          {
            name: "decimalsA";
            type: "u8";
          },
          {
            name: "decimalsB";
            type: "u8";
          },
          {
            name: "tokenA";
            docs: ["The vault's associated token accounts for token A and token B. Agent actions use only these."];
            type: "pubkey";
          },
          {
            name: "tokenB";
            type: "pubkey";
          },
          {
            name: "allowedPrograms";
            docs: ["Programs the vault calls: `[Orca Whirlpool, SPL Stake Pool]`."];
            type: {
              array: ["pubkey", 2];
            };
          },
          {
            name: "stakePool";
            docs: ["Stake pool for idle SOL, its pool token (the LST) and the vault's LST account (default: none)."];
            type: "pubkey";
          },
          {
            name: "lstMint";
            type: "pubkey";
          },
          {
            name: "lstAccount";
            type: "pubkey";
          },
          {
            name: "jobs";
            docs: ["Per job: `[Lp, Rebalance, Hedge, Lst]`."];
            type: {
              array: [
                {
                  defined: {
                    name: "jobState";
                  };
                },
                4,
              ];
            };
          },
          {
            name: "maxReferenceAgeSecs";
            type: "u32";
          },
          {
            name: "maxReferenceDeviationBps";
            type: "u16";
          },
          {
            name: "paused";
            docs: ["When set, the agent can do nothing but lower tiers and caps."];
            type: "bool";
          },
          {
            name: "position";
            docs: ["The Orca position the vault holds and the mint of its NFT (default: none)."];
            type: "pubkey";
          },
          {
            name: "positionMint";
            type: "pubkey";
          },
          {
            name: "positionFunder";
            docs: ["Who paid the position's rent; it gets the rent back when the position closes."];
            type: "pubkey";
          },
          {
            name: "hasRange";
            docs: [
              "Last range the vault placed liquidity in. The agent keeps its width and shifts it within the tier.",
            ];
            type: "bool";
          },
          {
            name: "tickLower";
            type: "i32";
          },
          {
            name: "tickUpper";
            type: "i32";
          },
          {
            name: "lpSwapUsed";
            docs: ["An LP swap ran since the position was closed; the next one waits for a new position."];
            type: "bool";
          },
          {
            name: "bump";
            type: "u8";
          },
          {
            name: "solBump";
            type: "u8";
          },
          {
            name: "moveBudget";
            docs: [
              "Value (token B raw units) the agent's last close took out of the pool. The agent's next open may put that back",
              "plus its LP tier share. Any open clears it, and so does the owner closing, withdrawing, or changing the agent,",
              "a tier, a cap, the limits or the pause.",
            ];
            type: "u128";
          },
          {
            name: "reserved";
            type: {
              array: ["u8", 48];
            };
          },
        ];
      };
    },
    {
      name: "vaultCreated";
      type: {
        kind: "struct";
        fields: [
          {
            name: "vault";
            type: "pubkey";
          },
          {
            name: "owner";
            type: "pubkey";
          },
          {
            name: "agent";
            type: "pubkey";
          },
          {
            name: "whirlpool";
            type: "pubkey";
          },
        ];
      };
    },
    {
      name: "vaultSettings";
      type: {
        kind: "struct";
        fields: [
          {
            name: "agent";
            docs: ["The agent's key (fee payer; acts within the limits, never withdraws)."];
            type: "pubkey";
          },
          {
            name: "caps";
            docs: ["Highest tier the agent may raise each job to, `[Lp, Rebalance, Hedge, Lst]`."];
            type: {
              array: ["u8", 4];
            };
          },
          {
            name: "cooldowns";
            docs: ["Cooldown seconds at tiers 1, 2 and 3, per job."];
            type: {
              array: [
                {
                  array: ["u32", 3];
                },
                4,
              ];
            };
          },
          {
            name: "maxReferenceAgeSecs";
            docs: ["How old the executor's reference price may be (seconds)."];
            type: "u32";
          },
          {
            name: "maxReferenceDeviationBps";
            docs: ["How far the pool price may be from the reference price (basis points of price)."];
            type: "u16";
          },
        ];
      };
    },
    {
      name: "withdrawn";
      type: {
        kind: "struct";
        fields: [
          {
            name: "vault";
            type: "pubkey";
          },
          {
            name: "to";
            type: "pubkey";
          },
          {
            name: "mint";
            type: "pubkey";
          },
          {
            name: "amount";
            type: "u64";
          },
          {
            name: "lamports";
            docs: ["Stray lamports swept from the vault's SOL account to the owner."];
            type: "u64";
          },
        ];
      };
    },
  ];
};
