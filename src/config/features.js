/**
 * 功能开关。
 *
 * cloudShare：把祝福和照片写进 src/config/supabase.js 指向的 Supabase 项目，
 * 生成 /?s=<uuid> 分享链接与二维码。表的 RLS 只开放 select / insert。
 */
export const features = {
  cloudShare: true,
};
