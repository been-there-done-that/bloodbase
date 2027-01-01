import DefaultTheme from 'vitepress/theme'
import Benchmarks from './Benchmarks.vue'
import './style.css'

export default { extends: DefaultTheme, enhanceApp: ({ app }) => app.component('Benchmarks', Benchmarks) }
