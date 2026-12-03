import { Link, Route, Routes } from "react-router-dom";

import { Home } from "./Home";
import { V2 } from "./v2/V2";
import { V3 } from "./v3/V3";

export const App = () => {
  return (
    <>
      <nav>
        <Link to="/" className="link-button brand">
          Supermosh
        </Link>
        <Link to="/v3" className="link-button">
          编辑器
        </Link>
        <Link to="/v2" className="link-button">
          旧版
        </Link>
        <span className="nav-spacer" />
        <a
          href="https://github.com/supermosh/supermosh.github.io"
          className="link-button"
          target="_blank"
          rel="noreferrer"
        >
          GitHub
        </a>
        <span className="nav-sep" />
        <a
          href="https://github.com/supermosh/supermosh.github.io/issues"
          className="link-button"
          target="_blank"
          rel="noreferrer"
        >
          反馈问题
        </a>
      </nav>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/v2" element={<V2 />} />
        <Route path="/v3" element={<V3 />} />
      </Routes>
    </>
  );
};
