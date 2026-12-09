const inputs=document.querySelectorAll('input[type="file"][name="receiptFile"]');
for(const input of inputs){
  const status=document.createElement('p');status.className='muted';status.setAttribute('role','status');status.setAttribute('aria-live','polite');input.insertAdjacentElement('afterend',status);
  input.addEventListener('change',async()=>{const file=input.files?.[0];if(!file){status.textContent='';return;}status.textContent=`Selected ${file.name} · ${(file.size/1024/1024).toFixed(1)} MB`;
    if(!['image/heic','image/heif'].includes(file.type)&&!file.name.toLowerCase().match(/\.hei[cf]$/))return;
    status.textContent=`Selected ${file.name} · ${(file.size/1024/1024).toFixed(1)} MB · Preparing your receipt…`;
    try{const {heicTo,isHeic}=await import('/assets/heic-to.js');if(!await isHeic(file))throw new Error('The file is not valid HEIC/HEIF.');const jpeg=await heicTo({blob:file,type:'image/jpeg',quality:.92});const derivative=new File([jpeg],`${file.name}.jpg`,{type:'image/jpeg'});let hidden=input.form.querySelector('input[name="receiptDerivative"]');if(!hidden){hidden=document.createElement('input');hidden.type='file';hidden.name='receiptDerivative';hidden.hidden=true;input.insertAdjacentElement('afterend',hidden);}const transfer=new DataTransfer();transfer.items.add(derivative);hidden.files=transfer.files;status.textContent=`Selected ${file.name} · ${(file.size/1024/1024).toFixed(1)} MB · Ready to upload.`;
    }catch{status.textContent=`Selected ${file.name} · ${(file.size/1024/1024).toFixed(1)} MB · We’ll prepare it securely after upload.`;}
  });
}
