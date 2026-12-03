import { Dispatch, SetStateAction, useState } from "react";

import { Section } from "../components/Section";
import { record } from "./lib";
import { NumberInput } from "./NumberInput";
import { Segment, Settings, Vid } from "./types";

export const Rendering = ({
  segments,
  vids,
  config,
  settings,
  setSettings,
  preprocessSettings,
}: {
  segments: Segment[];
  vids: Vid[];
  config: VideoDecoderConfig | null;
  settings: Settings;
  setSettings: Dispatch<SetStateAction<Settings>>;
  preprocessSettings: Settings;
}) => {
  const [rendering, setRendering] = useState(false);
  const [progress, setProgress] = useState(0);
  const [src, setSrc] = useState("");
  const [downloadName, setDownloadName] = useState("");

  return (
    <Section name="导出">
      <p>
        <NumberInput
          value={settings.width}
          onChange={(width) => setSettings({ ...settings, width })}
          min={4}
          step={4}
        />
        <span>&times;</span>
        <NumberInput
          value={settings.height}
          onChange={(height) => setSettings({ ...settings, height })}
          min={4}
          step={4}
        />
        <span>px</span>
        {[
          { name: "480p", width: 640, height: 480 },
          { name: "720p", width: 1280, height: 720 },
          { name: "1080p", width: 1920, height: 1080 },
        ].map(({ name, width, height }) => (
          <button
            key={name}
            onClick={() => setSettings({ width, height })}
            disabled={settings.width === width && settings.height === height}
          >
            {name}
          </button>
        ))}
        <button
          onClick={() =>
            setSettings({ width: settings.height, height: settings.width })
          }
        >
          宽高互换
        </button>
      </p>

      {segments.length === 0 || config === null ? (
        <p>请先在时间线里添加片段</p>
      ) : JSON.stringify(preprocessSettings) !== JSON.stringify(settings) ? (
        <p>导出设置与素材处理设置不一致，请先重新处理文件</p>
      ) : (
        <div>
          <button
            onClick={async () => {
              setRendering(true);
              setSrc("");

              const chunks = segments.flatMap((s) =>
                Array(s.repeat)
                  .fill(null)
                  .flatMap(() =>
                    vids
                      .find((vid) => vid.name === s.name)!
                      .chunks.slice(s.from, s.to),
                  ),
              );
              const mimeType = MediaRecorder.isTypeSupported("video/mp4")
                ? "video/mp4"
                : "video/webm";
              const newSrc = await record(
                chunks,
                config,
                mimeType,
                settings,
                setProgress,
              );
              setSrc(newSrc);
              setDownloadName(
                `Supermosh_${new Date()
                  .toISOString()
                  .substring(0, 19)
                  .replaceAll(":", "-")}.${
                  mimeType === "video/mp4" ? "mp4" : "webm"
                }`,
              );
              setRendering(false);
            }}
            disabled={rendering}
          >
            渲染视频
          </button>
          {rendering && <progress value={progress} />}
        </div>
      )}
      {src && (
        <>
          <p>
            <video
              style={{
                width: "100%",
                maxHeight: "50vh",
              }}
              src={src}
              muted
              loop
              controls
              playsInline
              autoPlay
            />
          </p>
          <p>
            <a className="link-button primary" download={downloadName} href={src}>
              下载视频
            </a>
          </p>
        </>
      )}
    </Section>
  );
};
