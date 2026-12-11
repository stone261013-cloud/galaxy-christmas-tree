/**
 * 功能开关。
 *
 * 这份代码来自 zwxll/galaxy-christmas-tree（上游未附许可证，版权归原作者）。
 * 它的「分享圣诞树」会把照片和祝福写进**原作者自建的 Supabase 项目**，
 * 也就是消耗他的额度。本地跑、自己部署时不应该这么做，所以默认关闭。
 *
 * 想给自己的副本开放分享：自己建一个 Supabase 项目，把 URL 和 key 填进
 * src/config/supabase.js，再把这个开关改成 true。
 */
export const features = {
  cloudShare: false,
};
