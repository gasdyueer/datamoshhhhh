import { mount, signal, Text, View, WebView } from "nsh";
import { Window } from "nsh/desktop";
import { Server } from "datamoshhhhh-native";

// The Rust side serves the built frontend (`dist/`) on a loopback port and
// returns its URL (`http://127.0.0.1:<port>/`) or a message starting with
// "error: ".
let url = Server.url();
let serving = url.startsWith("http");

const PROBE = `
setTimeout(() => {
  try {
    const canvas = document.createElement('canvas');
    const gpu = navigator.gpu;
    const info = {
      kind: 'probe',
      title: document.title,
      isolated: crossOriginIsolated,
      sab: typeof SharedArrayBuffer,
      gpu: !!gpu,
      href: location.href
    };
    if (window.nsh) window.nsh.postMessage(JSON.stringify(info));
  } catch (err) {
    if (window.nsh) window.nsh.postMessage(JSON.stringify({ kind: 'probe', error: String(err) }));
  }
}, 1500);
`;

function App() {
  const currentUrl = signal(url);
  const ready = signal(serving);
  const failure = signal("");
  const status = signal(serving ? "正在加载编辑器…" : "静态服务器启动失败");

  const retry = () => {
    const next = Server.url();
    if (next.startsWith("http")) {
      url = next;
      currentUrl.set(next);
      ready.set(true);
      failure.set("");
      status.set("正在加载编辑器…");
      return;
    }
    failure.set(next.replace(/^error:\s*/, ""));
    status.set("静态服务器启动失败");
  };

  return (
    <View style={{ flex: 1, backgroundColor: "#f7f7f5" }}>
      <If when={ready()} else={
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32 }}>
            <Text style={{ color: "#1f2328", fontSize: 18, fontWeight: "600", marginBottom: 12 }}>
              datamoshhhhh 无法启动本地页面服务
            </Text>
            <Text style={{ color: "#57606a", fontSize: 13, marginBottom: 8, textAlign: "center" }}>
              {failure() || status()}
            </Text>
            <Text style={{ color: "#57606a", fontSize: 12, marginBottom: 16, textAlign: "center" }}>
              {url.replace(/^error:\s*/, "")}
            </Text>
            <Text
              style={{
                color: "#0969da",
                fontSize: 14,
                paddingHorizontal: 16,
                paddingVertical: 8,
                backgroundColor: "#ffffff",
                borderRadius: 6,
              }}
              onPress={retry}
            >
              重试
            </Text>
          </View>
        }>
        <WebView
          src={currentUrl()}
          style={{ flex: 1 }}
          injectedJavaScript={PROBE}
          onLoad={(e) => status.set("已加载：" + (e.title || e.url))}
          onNavigationStateChange={(e) => {
            if (e.title) status.set("已加载：" + e.title);
          }}
          onMessage={(e) => {
            try {
              const msg = JSON.parse(e.data);
              if (msg.kind === "probe") {
                console.log("datamoshhhhh probe", msg);
              }
            } catch {
              console.log("datamoshhhhh page", e.data);
            }
          }}
          onError={(e) => failure.set((e.code ? e.code + " " : "") + e.message)}
        />
      </If>
      <If when={ready() && !!failure()}>
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            padding: 12,
            backgroundColor: "#fff1f0",
          }}
        >
          <Text style={{ color: "#cf222e", fontSize: 13 }}>页面错误：{failure()}</Text>
        </View>
      </If>
    </View>
  );
}

mount(() => (
  <Window id="main">
    <App />
  </Window>
));
