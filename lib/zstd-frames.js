'use strict';
const {Transform}=require('node:stream');

// Node 24.16 can finish a truncated zstd stream without an error. Validate the
// frame/block envelope before accepting EOF; native zstd still performs the
// decompression and checksum validation. RFC 8878 sections 3.1.1 and 3.1.2.
class ZstdFrames extends Transform {
  constructor(options={}) {
    super(options);this.stage='magic';this.need=4;this.header=Buffer.alloc(18);this.have=0;
    this.left=0;this.frames=0;this.checksum=false;this.last=false;
  }
  next(stage,need){this.stage=stage;this.need=need;this.have=0;}
  endFrame(){this.frames++;this.next('magic',4);}
  endBlock(){if(!this.last)this.next('block-header',3);else if(this.checksum)this.next('checksum',4);else this.endFrame();}
  acceptHeader(){
    const b=this.header;
    if(this.stage==='magic'){
      const magic=b.readUInt32LE(0);
      if(magic===0xfd2fb528)this.next('descriptor',1);
      else if(magic>=0x184d2a50&&magic<=0x184d2a5f)this.next('skip-size',4);
      else throw new Error('Invalid zstd frame magic');
    }else if(this.stage==='descriptor'){
      const descriptor=b[0];if(descriptor&8)throw new Error('Reserved zstd frame flag');
      const single=!!(descriptor&32),sizeFlag=descriptor>>>6;
      this.checksum=!!(descriptor&4);
      this.next('frame-header',(single?0:1)+[0,1,2,4][descriptor&3]+(sizeFlag?[0,2,4,8][sizeFlag]:single?1:0));
    }else if(this.stage==='frame-header')this.next('block-header',3);
    else if(this.stage==='block-header'){
      const block=b.readUIntLE(0,3),type=(block>>>1)&3,size=block>>>3;
      if(type===3||size>128*1024)throw new Error('Invalid zstd block');
      this.last=!!(block&1);this.left=type===1?1:size;this.next('block',0);
      if(!this.left)this.endBlock();
    }else if(this.stage==='checksum')this.endFrame();
    else if(this.stage==='skip-size'){
      this.left=b.readUInt32LE(0);this.next('skip',0);if(!this.left)this.endFrame();
    }
  }
  _transform(chunk,encoding,callback){
    try{
      let at=0;
      while(at<chunk.length){
        if(this.stage==='block'||this.stage==='skip'){
          const n=Math.min(this.left,chunk.length-at);this.left-=n;at+=n;
          if(!this.left){if(this.stage==='skip')this.endFrame();else this.endBlock();}
        }else{
          const n=Math.min(this.need-this.have,chunk.length-at);chunk.copy(this.header,this.have,at,at+n);this.have+=n;at+=n;
          if(this.have===this.need)this.acceptHeader();
        }
      }
      callback(null,chunk);
    }catch(error){callback(error);}
  }
  _flush(callback){callback(this.stage==='magic'&&!this.have&&this.frames?null:new Error('Truncated zstd frame'));}
}
module.exports={ZstdFrames};
