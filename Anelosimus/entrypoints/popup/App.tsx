import { createSignal } from "solid-js";
import "./App.css";

function App() {
  const [error, setError] = createSignal(null);
  function activate() {
    browser.runtime
      .sendMessage({ action: "activate" })
      .then((response) => {
        if (!response.success) {
          setError(response.reason);
        }
      })
      .catch((err) => setError(err));
  }

  return (
    <>
      <button
        onClick={() => {
          activate();
        }}
      >
        Activate
      </button>
      {error() ? null : <p>{error()}</p>}
    </>
  );
}

export default App;
