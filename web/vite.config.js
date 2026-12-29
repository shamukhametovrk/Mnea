import {defineConfig} from 'vite'
import {appendFileSync,copyFileSync,mkdirSync,readdirSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

// PDF.js looks up built-in resources by their original names. Ship only
// rendering resources, including their licenses in the release inventory.
const pdfResources={
  name:'pdf-resources',
  apply:'build',
  writeBundle({dir}){
    const source=fileURLToPath(new URL('./node_modules/pdfjs-dist/',import.meta.url))
    for(const folder of ['cmaps','iccs','standard_fonts','wasm']){
      const dest=join(dir,'pdfjs',folder)
      mkdirSync(dest,{recursive:true})
      for(const name of readdirSync(join(source,folder))){
        if(folder==='wasm'&&!/jbig2|openjpeg|qcms/i.test(name))continue
        const path=join(source,folder,name)
        if(name.startsWith('LICENSE')){
          appendFileSync(join(dir,'THIRD_PARTY.md'),'\n\n## pdfjs-dist/'+folder+'/'+name+'\n\n'+readFileSync(path,'utf8'))
        }else copyFileSync(path,join(dest,name))
      }
    }
  }
}

export default defineConfig({
  plugins:[pdfResources],
  build:{
    license:{fileName:'THIRD_PARTY.md'},
    chunkSizeWarningLimit:1200,
    assetsInlineLimit:0
  }
})
