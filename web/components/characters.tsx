/** The council: Kit the fox (lead), Lumen the owl (analyst), Nyx the cat (risk). */

export type AgentKey = "kit" | "lumen" | "nyx";
export type Mood = "calm" | "happy" | "think" | "alert";

export const AGENTS: Record<AgentKey, { name: string; role: string; color: string }> = {
  kit: { name: "Kit", role: "Lead", color: "var(--ember)" },
  lumen: { name: "Lumen", role: "Analyst", color: "var(--amber)" },
  nyx: { name: "Nyx", role: "Risk", color: "var(--lilac)" },
};

export function Fox({ size = 40, mood = "calm" }: { size?: number; mood?: Mood }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden>
      <path d="M9 27L15 5l14 13z" fill="#ff8a3d" />
      <path d="M55 27L49 5 35 18z" fill="#ff8a3d" />
      <path d="M13.2 11.5L15 5l4.6 5z" fill="#3b1e10" />
      <path d="M50.8 11.5L49 5l-4.6 5z" fill="#3b1e10" />
      <path d="M16 18l4.5 2.5L15 24zM48 18l-4.5 2.5L49 24z" fill="#ffd2b0" opacity=".7" />
      <path d="M7 29Q9 16 32 16t25 13q0 15-25 27Q7 44 7 29z" fill="#ff8a3d" />
      <path d="M7.5 31Q20 34 32 56 11 46 7.5 31zM56.5 31Q44 34 32 56 53 46 56.5 31z" fill="#ffe8d4" />
      <path d="M24 41q8-7 16 0-3 9-8 14-5-5-8-14z" fill="#ffe8d4" />
      {mood === "happy" ? (
        <path
          d="M18.5 31.5q4-4.5 8 0M37.5 31.5q4-4.5 8 0"
          stroke="#2a1406"
          strokeWidth="2.6"
          strokeLinecap="round"
          fill="none"
        />
      ) : mood === "think" ? (
        <>
          <circle cx="23" cy="30" r="2.8" fill="#2a1406" />
          <circle cx="41" cy="30" r="2.8" fill="#2a1406" />
          <circle cx="24" cy="29" r=".9" fill="#fff" />
          <circle cx="42" cy="29" r=".9" fill="#fff" />
          <path d="M18 24.5l8 1.5M46 24.5l-8 1.5" stroke="#b5561d" strokeWidth="1.8" strokeLinecap="round" />
        </>
      ) : (
        <>
          <circle cx="23" cy="31" r="3" fill="#2a1406" />
          <circle cx="41" cy="31" r="3" fill="#2a1406" />
          <circle cx="24.1" cy="29.9" r="1" fill="#fff" />
          <circle cx="42.1" cy="29.9" r="1" fill="#fff" />
        </>
      )}
      <ellipse cx="32" cy="45.5" rx="2.8" ry="2.1" fill="#2a1406" />
      <path d="M32 19.5c-3 3.6-2.2 7 0 8.4 2.2-1.4 3-4.8 0-8.4z" fill="#ffe08a" />
    </svg>
  );
}

function Owl({ size = 40, mood = "calm" }: { size?: number; mood?: Mood }) {
  const py = mood === "think" ? -2.2 : 0;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden>
      <path d="M13 17l6-11 7 9zM51 17l-6-11-7 9z" fill="#9a5f27" />
      <path d="M32 10c16 0 22 12 22 26S44 58 32 58 10 50 10 36 16 10 32 10z" fill="#c98a3e" />
      <ellipse cx="32" cy="47" rx="13" ry="9.5" fill="#f1d4a0" />
      <path
        d="M26 45l3 2.6 3-2.6M32 49.5l3 2.6 3-2.6M26 52l2 1.6 2-1.6"
        stroke="#c98a3e"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <circle cx="23" cy="30" r="10" fill="#fff3dc" />
      <circle cx="41" cy="30" r="10" fill="#fff3dc" />
      <circle cx="23" cy={30 + py} r="6.4" fill="#f2c14e" />
      <circle cx="41" cy={30 + py} r="6.4" fill="#f2c14e" />
      <circle cx="23" cy={30 + py} r="4.2" fill="#1a1824" />
      <circle cx="41" cy={30 + py} r="4.2" fill="#1a1824" />
      <circle cx="24.6" cy={28.4 + py} r="1.5" fill="#fff" />
      <circle cx="42.6" cy={28.4 + py} r="1.5" fill="#fff" />
      <path d="M29 37h6l-3 5.5z" fill="#f08a2e" />
      {mood === "think" && (
        <>
          <circle cx="52" cy="14" r="2" fill="#f2c14e" />
          <circle cx="57" cy="8" r="1.3" fill="#f2c14e" opacity=".7" />
        </>
      )}
    </svg>
  );
}

function Cat({ size = 40, mood = "calm" }: { size?: number; mood?: Mood }) {
  const pw = mood === "alert" ? 2.6 : 1.6;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden>
      <path d="M11 32L13 7l15 12zM53 32L51 7 36 19z" fill="#23202f" stroke="#3a3550" />
      <path d="M15.5 24l1-11 7 6.5zM48.5 24l-1-11-7 6.5z" fill="#b9a8ff" opacity=".45" />
      <ellipse cx="32" cy="37" rx="22" ry="19" fill="#23202f" stroke="#3a3550" />
      <path d="M17 35q6-6.5 12 0-6 5.5-12 0zM35 35q6-6.5 12 0-6 5.5-12 0z" fill="#c6f08a" />
      <rect x={23 - pw / 2} y="31" width={pw} height="8" rx={pw / 2} fill="#14121c" />
      <rect x={41 - pw / 2} y="31" width={pw} height="8" rx={pw / 2} fill="#14121c" />
      {mood !== "alert" && <path d="M15.5 34Q23 26 30.5 34V28h-15zM33.5 34Q41 26 48.5 34V28h-15z" fill="#23202f" />}
      <path d="M32 21.5l3.2 3.2L32 29l-3.2-4.3z" fill="#b9a8ff" />
      <path d="M30 43h4l-2 2.6z" fill="#ff9db0" />
      <path
        d="M32 45.6q-2 2.6-4.4 1.2M32 45.6q2 2.6 4.4 1.2"
        stroke="#8c86a6"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
      <path
        d="M8 40l11 1.5M8 45l11-1M56 40l-11 1.5M56 45l-11-1"
        stroke="#5e587a"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
      {mood === "alert" && <path d="M56 18v6M56 27v1.4" stroke="#ff6f7d" strokeWidth="2.4" strokeLinecap="round" />}
    </svg>
  );
}

const DRAW = { kit: Fox, lumen: Owl, nyx: Cat } as const;

export function Avatar({ agent, size = 40, mood }: { agent: AgentKey; size?: number; mood?: Mood | undefined }) {
  const Draw = DRAW[agent];
  return (
    <span className={`ava ${agent}`} style={{ width: size, height: size }}>
      <Draw size={Math.round(size * 0.86)} mood={mood ?? "calm"} />
    </span>
  );
}
