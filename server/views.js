export const VIEWS = [
  { key: 'front', label: '正面', filename: '01_正面.png', instruction: '服装正面对镜头，左右对称，衣身完整居中，展示领口、门襟和正面全部细节。' },
  { key: 'back', label: '背面', filename: '02_背面.png', instruction: '服装背面对镜头，如同将同一件服装精确旋转180度，完整展示后领、后背与下摆结构。' },
  { key: 'left', label: '左侧', filename: '03_左侧.png', instruction: '服装左侧90度侧面对镜头，清晰展示左侧轮廓、袖型、侧缝与衣长。' },
  { key: 'right', label: '右侧', filename: '04_右侧.png', instruction: '服装右侧90度侧面对镜头，清晰展示右侧轮廓、袖型、侧缝与衣长。' },
  { key: 'top', label: '顶部', filename: '05_顶部.png', instruction: '从服装正上方向下俯拍，展示领口、肩线、袖型及顶部结构，保持服装完整可读。' },
  { key: 'bottom', label: '底部', filename: '06_底部.png', instruction: '从服装下方向上展示下摆、底部收口与内侧结构，构图自然，保持服装主体完整。' },
  { key: 'front_side', label: '前侧45°', filename: '07_前侧45度.png', instruction: '服装朝左前方旋转45度，以正面三分之四视角同时展示正面与左侧的结构和体积。' },
  { key: 'back_side', label: '后侧45°', filename: '08_后侧45度.png', instruction: '服装朝右后方旋转45度，以背面三分之四视角同时展示背面与右侧的结构和体积。' },
];

export const MODEL_PRESETS = [
  { id: 'qwen-image-3.0', name: '千问 Image 3.0', rpm: 20, inflight: 10, note: '质量与速度均衡' },
  { id: 'qwen-image-3.0-pro', name: '千问 Image 3.0 Pro', rpm: 5, inflight: 10, note: '更高画质' },
  { id: 'qwen-image-2.1-pro', name: '千问 Image 2.1 Pro', rpm: 20, inflight: 10, note: '多参考图' },
  { id: 'qwen-image-2.1-turbo', name: '千问 Image 2.1 Turbo', rpm: 120, inflight: 10, note: '高吞吐优先' },
];

export const DEFAULT_BASE_PROMPT = '以输入图片中的同一件服装为唯一参考，生成服装电商详情页的多视角产品图。严格保持服装的品类、颜色、图案、印花文字、面料质感、版型比例、领口、袖型、门襟、口袋和辅料一致，不更换款式，不增加配饰。纯色浅灰无缝背景，柔和均匀的摄影棚光线，无模特、无人体、无衣架，服装立体完整展示，主体居中，边缘无裁切，真实产品摄影，高清细节。参考图不可见的结构可根据同一款式合理重建，但不得改变已可见的设计。';

export function buildViewPrompt(basePrompt, view) {
  return `${basePrompt.trim()}\n本张只生成「${view.label}」视角：${view.instruction}\n画面中只出现这一件服装，只输出一张产品图，不要拼图，不要多视角并列，不要标注文字。`;
}

export function getView(key) {
  const view = VIEWS.find((item) => item.key === key);
  if (!view) throw new Error(`未知视角: ${key}`);
  return view;
}
