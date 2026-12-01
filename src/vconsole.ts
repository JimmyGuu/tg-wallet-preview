import VConsole from 'vconsole'

// 页面开了 require-corp，外链脚本会被拦截，所以把面板打进包里。
// 这条模块必须是 main.ts 的第一条 import，启动期的日志才能进面板。
new VConsole({ theme: 'dark' })
