import { Link } from "react-router-dom";

import { otherWorks, press, selectedWorks } from "./worldwide";

const S3 = "https://supermosh.s3.eu-west-3.amazonaws.com";

export const Home = () => (
  <main className="Home">
    <header>
      <h1>浏览器里的 datamosh 编辑器</h1>
      <p>
        Datamosh（数据摩西）是视频故障效果里最难掌握的一种，过去需要相当专业的技术功底才能做出来。
      </p>
      <p>
        Supermosh 把它变成人人都能用的免费网页工具 —— 上传素材，排好时间线，直接导出视频。
      </p>
      <div className="button-row">
        <Link to="/v3" className="link-button primary">
          开始制作
        </Link>
        <a
          href="https://youtu.be/XRUw0BtkUXc"
          className="link-button"
          target="_blank"
          rel="noreferrer"
        >
          观看教程
        </a>
      </div>
      <div className="meta-row">
        <a href="https://youtu.be/M1OCjF-aJyo" target="_blank" rel="noreferrer">
          旧版教程
        </a>
        <span className="dot">·</span>
        <a
          href="https://www.instagram.com/p/DK4q_mNMQWb/"
          target="_blank"
          rel="noreferrer"
        >
          发布公告
        </a>
        <span className="dot">·</span>
        <span>
          作者 <a href="https://ninofiliu.com">Nino Filiu</a>
        </span>
      </div>
    </header>

    <video
      className="hero-video"
      crossOrigin="anonymous"
      src={`${S3}/cover.mp4`}
      muted
      autoPlay
      loop
      playsInline
    />

    <div className="faq">
      <div className="q">
        <h1>什么是 datamosh？</h1>
        <p>
          它利用 mp4 这类视频压缩算法的一个特性：只要不按原本的顺序播放帧，画面就会崩坏成故障效果。
        </p>
      </div>
      <video
        crossOrigin="anonymous"
        src={`${S3}/1.mp4`}
        muted
        autoPlay
        loop
        playsInline
      />

      <div className="q">
        <h1>和别的方案比呢？</h1>
        <p>
          传统做法有两种：一是用命令行 ffmpeg 预处理，再拿二十年前的 avidemux 手工改帧；二是买剪辑软件里价格不菲的插件。
        </p>
        <p>Supermosh 想做的，是让不懂技术的创作者也能玩故障视频。</p>
      </div>
      <video
        crossOrigin="anonymous"
        src={`${S3}/4.mp4`}
        muted
        autoPlay
        loop
        playsInline
      />

      <div className="q">
        <h1>它是怎么工作的？</h1>
        <p>
          借助 <a href="https://mediabunny.dev/">Mediabunny</a> 和{" "}
          <a
            href="https://developer.mozilla.org/en-US/docs/Web/API/WebCodecs_API"
            target="_blank"
            rel="noreferrer"
          >
            WebCodecs
          </a>
          ，把视频转成 baseline H.264 —— 一种最适合做故障效果的 mp4 —— 然后按你在
          <Link to="/v3">编辑器</Link>里设定的效果和时间重排帧序。
        </p>
        <p>
          仓库里也提供了纯 JavaScript 的示例代码，可以脱离界面直接生成 datamosh。
        </p>
      </div>
      <video
        crossOrigin="anonymous"
        src={`${S3}/3.mp4`}
        muted
        autoPlay
        loop
        playsInline
      />

      <div className="q">
        <h1>真的免费吗？</h1>
        <p>免费到我能做到的极限：不需要账号，没有次数限制。</p>
        <p>
          没有任何追踪，所有计算都在你的浏览器里完成 —— 素材不会上传给任何人，包括我。
        </p>
        <p>
          代码是
          <a
            href="https://github.com/supermosh/supermosh.github.io"
            target="_blank"
            rel="noreferrer"
          >
            开源的
          </a>
          。导出视频没有水印，随便你怎么用。
        </p>
        <p>
          不过我一直很乐意看到大家的作品，联系方式都在
          <a href="https://ninofiliu.com" target="_blank" rel="noreferrer">
            我的网站
          </a>
          。
        </p>
      </div>
      <video
        crossOrigin="anonymous"
        src={`${S3}/5.mp4`}
        muted
        autoPlay
        loop
        playsInline
      />

      <div className="q">
        <h1>我的视频会被上传吗？</h1>
        <p>
          不会。渲染全程在本机浏览器内存里完成，关掉页面就没了。这也是为什么大文件处理起来会比较吃内存。
        </p>
      </div>
      <video
        crossOrigin="anonymous"
        src={`${S3}/2.mp4`}
        muted
        autoPlay
        loop
        playsInline
      />
    </div>

    <div className="closing">
      <h1>用 Supermosh 做的作品</h1>
      <ul className="link-list">
        {selectedWorks.map((work, i) => (
          <li key={i}>
            <a href={work.href} target="_blank" rel="noreferrer">
              {work.title}
            </a>
          </li>
        ))}
      </ul>
      <p className="hint">
        以及{" "}
        {otherWorks.map((work, i) => (
          <span key={i}>
            <a href={work.href} target="_blank" rel="noreferrer">
              {work.title}
            </a>
            、
          </span>
        ))}
        等数百件作品。更多见{" "}
        <a
          href="https://www.youtube.com/results?search_query=supermosh"
          target="_blank"
          rel="noreferrer"
        >
          YouTube
        </a>
        、
        <a
          href="https://www.tiktok.com/search?q=supermosh"
          target="_blank"
          rel="noreferrer"
        >
          TikTok
        </a>
        、
        <a
          href="https://www.instagram.com/explore/search/keyword/?q=supermosh"
          target="_blank"
          rel="noreferrer"
        >
          Instagram
        </a>
        。
      </p>

      <h1 className="section-gap">媒体报道</h1>
      <ul className="link-list">
        {press.map((p, i) => (
          <li key={i}>
            <a href={p.href} target="_blank" rel="noreferrer">
              {p.title}
            </a>
          </li>
        ))}
      </ul>
    </div>

    <div className="colophon">
      © Nino Filiu {new Date().getFullYear()} · GPL-3.0 · 本项目为本地副本
    </div>
  </main>
);
