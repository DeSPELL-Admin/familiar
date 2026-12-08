import { Icon } from "./icons.tsx";

/** The chat box under a setup thread. Questions to the council open inside a vault; here it only shows where. */
export function Composer() {
  return (
    <div className="composer">
      <form onSubmit={(e) => e.preventDefault()}>
        <input aria-label="Ask the council anything" placeholder="Ask the council anything" disabled />
        <button type="submit" className="send" aria-label="Send" disabled>
          <Icon.up />
        </button>
      </form>
    </div>
  );
}
