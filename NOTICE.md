# 来源与使用限制 / Attribution

本副本基于 **zwxll/galaxy-christmas-tree**（https://github.com/zwxll/galaxy-christmas-tree）
在提交 `ac0561a` 的基础上修改而来。

## 版权

原始代码、视觉设计与文案的版权归原作者 **zwxll** 所有。上游仓库**未附开源许可证**，
因此默认保留所有权利。本副本仅作个人学习与自用，不主张对原始作品的任何权利，
也不对原作品重新授权（本仓库不提供 MIT 或其他许可）。

## 与原作的差异

- 移动端性能优化（关闭 backdrop-filter、照片纹理降采样、分辨率分档、FPS 自动降档）
- 首屏体积优化（mediapipe / qrcode 惰性加载与分包）
- 修复分享页在手机上找不到「制作我的圣诞树」入口
- WebGL context lost 自动恢复
- 移除开场的默认祝福文案
- 默认关闭云端分享（见下方说明）

## 云端分享

「分享圣诞树」功能依赖原作者自建的 Supabase 项目。为避免消耗他的配额，
本副本通过 `src/config/features.js` 里的 `features.cloudShare = false` 默认关闭。
如需启用，请自建 Supabase 项目，并把 `src/config/supabase.js` 里的地址与 key 换成自己的。

## 请勿

- 将本副本作为原创作品公开发布或商业分发；
- 使用原作者的后端服务承载你自己的流量。

如果你喜欢这个项目，请到原仓库 Star 并关注作者。
