import { Component } from "react";

const reloadKey = "fairticket.module-reload";
const moduleFailure = (error) => /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(error?.message || String(error));

/** 自動重新整理一次；1 分鐘內又失敗就不再重整，避免新版資源失效造成循環（之後再部署新版仍可自動重整）。 */
export function reloadModuleOnce() {
  try {
    if (Date.now() - Number(sessionStorage.getItem(reloadKey) || 0) < 60_000) return false;
    sessionStorage.setItem(reloadKey, String(Date.now()));
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}

export default class ErrorBoundary extends Component {
  state = { error: null };
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error) {
    console.error(error);
    if (moduleFailure(error)) reloadModuleOnce();
  }
  onPreloadError = (event) => {
    event.preventDefault();
    if (!reloadModuleOnce()) this.setState({ error: event.payload || new Error("頁面程式載入失敗") });
  };
  componentDidMount() { window.addEventListener("vite:preloadError", this.onPreloadError); }
  componentWillUnmount() { window.removeEventListener("vite:preloadError", this.onPreloadError); }
  render() {
    if (this.state.error) return <div className="page notice bad" role="alert"><h1>這一頁出了點問題</h1><button className="btn" onClick={() => window.location.reload()}>重新整理</button></div>;
    return this.props.children;
  }
}
