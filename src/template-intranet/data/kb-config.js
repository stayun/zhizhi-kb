// 内网版配置：改完本文件重新构建即可，无需改动 app.js。
// qa.url 留空（或 qa.enabled 为 false）时，「去创空间问答」按钮不显示。
window.__KB_CONFIG__ = {
  qa: {
    enabled: true,
    label: '去创空间问答',
    url: '',
    hint: '需插入员工数字证书并按指纹登录'
  }
};
