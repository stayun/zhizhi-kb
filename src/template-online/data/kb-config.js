// 外网版 AI 回答配置：改完本文件重新构建即可，无需改动 app.js。
// 这里不放任何 API Key；Key 由用户在自己的浏览器「AI 设置」里填写。
window.__KB_AI__ = {
  enabled: true,
  providers: [
    { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    { id: 'moonshot', label: 'Moonshot / Kimi', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
    { id: 'zhipu', label: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
    { id: 'dashscope', label: '通义千问（DashScope 兼容）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
    { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: '' },
    { id: 'custom', label: '自定义（OpenAI 兼容）', baseUrl: '', model: '' }
  ],
  defaultProvider: 'deepseek',
  autoAnswerOnSubmit: true,
  maxSources: 6,
  contextChars: 6000,
  entryChars: 180,
  stream: true,
  timeoutMs: 60000,
  maxAnswerChars: 1500
};
