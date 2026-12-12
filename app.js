'use strict';

// Данные — только в IndexedDB на данном устройстве. Никакого сетевого API.
const DB_NAME = 'pomoyka-local';
const DB_VERSION = 2;
const ENTRY_STORE = 'entries';
const BLOB_STORE = 'blobs';
const LABELS = {link:'Ссылка', image:'Фото', video:'Видео', text:'Текст', file:'Файл'};
const CATEGORY_TITLES = {link:'Ссылки',image:'Фото',video:'Видео',text:'Текст',file:'Другие файлы',favorites:'Избранное'};
const ICONS = {
  link: '<path d="M10 13.5l4-4M8.5 16.25H7a4.5 4.5 0 0 1 0-9h3M15.5 7.75H17a4.5 4.5 0 0 1 0 9h-3"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.6" r="1.7"/><path d="M4 17l5.1-5 4.2 3.8 2.2-2.1 4.5 4.7"/>',
  video: '<rect x="3" y="7" width="18" height="14" rx="2"/><path d="M3 7l1-4h16l1 4M9 3l-2 4m8-4l-2 4M3 11h18"/>',
  text: '<path d="M6 3h9l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z"/><path d="M14.5 3v5h4.5M8.5 12h7M8.5 16h5"/>',
  file: '<path d="M7 3h7l5 5v13H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/><path d="M14 3v5h5"/>'
};

const $ = id => document.getElementById(id);
const state = {db:null, entries:[], mode:'home', searching:false, currentId:null, renameId:null, selecting:false};
const selectedIds=new Set();
let bulkSharePayload=null;
let bulkShareSerial=0;
let thumbUrls = [];
let viewerUrl = null;
let toastTimeout;
let renderCounter = 0;
let openSwipeRow=null;
let menuSharePayload=null;
let menuShareSerial=0;
let searchTimeout;

const THEME_KEY='pomoyka-theme';
function applyTheme(light) {
  document.documentElement.dataset.theme=light?'light':'dark';
  document.querySelector('meta[name="theme-color"]').content=light?'#f5f5f7':'#090909';
  $('themeToggle')?.setAttribute('aria-checked',String(light));
}
try{applyTheme(localStorage.getItem(THEME_KEY)==='light');}catch{applyTheme(false);}

function newId() {
  return typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Date.now()+'-'+Math.random().toString(36).slice(2);
}
function svgFor(type) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  // Содержимое берётся исключительно из фиксированных констант нашего кода.
  svg.innerHTML = ICONS[type] || ICONS.file;
  return svg;
}
function getErrorMessage(error) {
  if (error?.name === 'QuotaExceededError') return 'Не хватает доступного места для хранения файла.';
  return 'Не удалось сохранить данные. Проверь свободное место на iPhone.';
}
function showToast(message) {
  const toast=$('toast');
  clearTimeout(toastTimeout);
  // Вторая команда сразу убирает предыдущий toast и запускает его анимацию с нуля.
  toast.style.transition='none';
  toast.classList.remove('show');
  toast.getBoundingClientRect(); // отдельный кадр состояния "скрыто" без таймера
  toast.textContent=message;
  toast.style.transition='';
  toast.classList.add('show');
  toastTimeout=setTimeout(()=>toast.classList.remove('show'),3000);
}
function openDB() {
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open(DB_NAME,DB_VERSION);
    request.onupgradeneeded=event=>{
      const database=request.result;
      const transaction=request.transaction;
      if (!database.objectStoreNames.contains(ENTRY_STORE)) database.createObjectStore(ENTRY_STORE,{keyPath:'id'});
      if (!database.objectStoreNames.contains(BLOB_STORE)) database.createObjectStore(BLOB_STORE,{keyPath:'id'});
      // Перенос вложений из возможной ранней версии, чтобы они не пропали при обновлении.
      if (event.oldVersion>0 && event.oldVersion<2) {
        const entries=transaction.objectStore(ENTRY_STORE);
        const blobs=transaction.objectStore(BLOB_STORE);
        const cursorRequest=entries.openCursor();
        cursorRequest.onsuccess=()=>{
          const cursor=cursorRequest.result;
          if (!cursor) return;
          const record=cursor.value;
          if (record.file instanceof Blob) {
            const attachment=record.file;
            blobs.put({id:record.id,blob:attachment});
            record.originalName=record.originalName || attachment.name || '';
            record.mime=attachment.type || '';
            record.size=attachment.size || 0;
            delete record.file;
            cursor.update(record);
          }
          cursor.continue();
        };
      }
    };
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
    request.onblocked=()=>reject(new Error('База данных занята другой вкладкой'));
  });
}
function txRun(storeNames,mode,callback) {
  return new Promise((resolve,reject)=>{
    const tx=state.db.transaction(storeNames,mode);
    let req;
    try {req=callback(tx);} catch(error) {tx.abort();reject(error);return;}
    tx.oncomplete=()=>resolve(req?.result);
    tx.onerror=()=>reject(tx.error||new Error('Ошибка IndexedDB'));
    tx.onabort=()=>reject(tx.error||new Error('Операция прервана'));
  });
}
const readAll=()=>txRun([ENTRY_STORE],'readonly',tx=>tx.objectStore(ENTRY_STORE).getAll());
const readBlob=id=>txRun([BLOB_STORE],'readonly',tx=>tx.objectStore(BLOB_STORE).get(id)).then(row=>row?.blob||null);
function saveRecord(entry,blob) {
  return txRun([ENTRY_STORE,BLOB_STORE],'readwrite',tx=>{
    tx.objectStore(ENTRY_STORE).put(entry);
    if (blob) tx.objectStore(BLOB_STORE).put({id:entry.id,blob});
  });
}
function updateRecord(id,change) {
  return txRun([ENTRY_STORE],'readwrite',tx=>{
    const store=tx.objectStore(ENTRY_STORE);
    const request=store.get(id);
    request.onsuccess=()=>{
      if(request.result)change(request.result,store);
    };
  });
}
function renameRecord(id,title) {
  return updateRecord(id,(entry,store)=>{
    entry.title=title;
    store.put(entry);
  });
}
function setPinned(id,pinned) {
  return updateRecord(id,(entry,store)=>{
    if(Boolean(entry.pinOrder)===pinned)return;
    if(!pinned){
      delete entry.pinOrder;
      store.put(entry);
      return;
    }
    // Считаем порядок внутри той же транзакции, чтобы вкладки не заняли одно место.
    let lastOrder=0;
    const request=store.openCursor();
    request.onsuccess=()=>{
      const cursor=request.result;
      if(cursor){
        lastOrder=Math.max(lastOrder,cursor.value.pinOrder||0);
        cursor.continue();
        return;
      }
      entry.pinOrder=lastOrder+1;
      store.put(entry);
    };
  });
}
function deleteRecords(ids) {
  return txRun([ENTRY_STORE,BLOB_STORE],'readwrite',tx=>{
    const entries=tx.objectStore(ENTRY_STORE),blobs=tx.objectStore(BLOB_STORE);
    ids.forEach(id=>{entries.delete(id);blobs.delete(id);});
  });
}
function clearAllRecords() {
  return txRun([ENTRY_STORE,BLOB_STORE],'readwrite',tx=>{
    tx.objectStore(ENTRY_STORE).clear();tx.objectStore(BLOB_STORE).clear();
  });
}

function recordName(entry) {
  return entry.title || entry.originalName || (entry.type==='link'?(entry.text||entry.content):'') ||
    (entry.type==='text'?String(entry.text||entry.content||'').trim().split('\n')[0].slice(0,70):'') || 'Без названия';
}
function recordText(entry){return entry.text ?? entry.content ?? '';}
// Единственная проверка для ВСЕХ мест с кнопкой «Копировать».
// Произвольные файлы не являются переносимым ClipboardItem в Safari.
function canCopyRecord(entry){
  if(!entry)return false;
  if(entry.type==='link' || entry.type==='text'){
    return Boolean(String(recordText(entry)||'').trim()) && typeof navigator.clipboard?.writeText==='function';
  }
  if(entry.type!=='image' || !navigator.clipboard?.write || typeof ClipboardItem==='undefined')return false;
  if(typeof ClipboardItem.supports==='function' && !ClipboardItem.supports('image/png'))return false;
  const mime=inferFileMime(entry).toLowerCase();
  // Не показываем кнопку у неподдерживаемого/неопознанного типа картинки.
  return ['image/png','image/jpeg','image/webp','image/gif','image/heic','image/heif','image/bmp','image/avif'].includes(mime);
}
function timeLabel(timestamp) {
  const date=new Date(timestamp), now=new Date();
  const midnight=new Date(now.getFullYear(),now.getMonth(),now.getDate()).getTime();
  const clock=date.toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'});
  if (timestamp>=midnight) return 'Сегодня, '+clock;
  if (timestamp>=midnight-86400000) return 'Вчера, '+clock;
  return date.toLocaleDateString('ru-RU')+', '+clock;
}
function releaseThumbs() {thumbUrls.forEach(u=>URL.revokeObjectURL(u));thumbUrls=[];}
function releaseViewer() {if(viewerUrl){URL.revokeObjectURL(viewerUrl);viewerUrl=null;}}
function closeDialog(id) {const dialog=$(id);if(dialog.open) dialog.close();}
function showDialog(id) {const dialog=$(id);if(!dialog.open)dialog.showModal();}

async function refresh() {
  state.entries=(await readAll()).sort((a,b)=>{
    if(a.pinOrder||b.pinOrder)return (a.pinOrder||Infinity)-(b.pinOrder||Infinity);
    return b.created-a.created||String(b.id).localeCompare(String(a.id));
  });
  render();
}
function render() {
  clearTimeout(searchTimeout);
  openSwipeRow=null;
  releaseThumbs();
  const serial=++renderCounter;
  const term=$('searchInput').value.trim().toLocaleLowerCase('ru-RU');
  const mode=state.mode;
  const inCategory=Boolean(CATEGORY_TITLES[mode]);
  let list=state.entries;
  if(mode==='favorites')list=list.filter(record=>record.favorite);
  else if(inCategory)list=list.filter(record=>record.type===mode);
  if(term)list=list.filter(record=>[recordName(record),record.originalName,recordText(record)].some(value=>String(value||'').toLocaleLowerCase('ru-RU').includes(term)));
  const limit=mode==='home'&&!term&&!state.selecting?4:Infinity;
  const visible=list.slice(0,limit);
  $('listTitle').textContent=mode==='home'?(term?'Результаты поиска':'Последние добавления'):mode==='all'?'Все добавления':CATEGORY_TITLES[mode];
  $('searchInput').placeholder=({link:'Поиск по ссылкам',image:'Поиск по фото',video:'Поиск по видео',favorites:'Поиск по избранному',home:'Поиск по помойке',all:'Поиск по помойке'})[mode] || 'Поиск по записям';
  $('searchInput').setAttribute('aria-label',$('searchInput').placeholder);
  $('backButton').classList.toggle('hidden',mode==='home');
  $('clearCategoryButton').classList.toggle('hidden',!inCategory||mode==='favorites');
  $('moreButton').classList.toggle('hidden',state.selecting||!(mode==='home'&&!term&&list.length>4));
  $('moreButton').textContent=`Ещё (${list.length-4})`;
  const extra=state.entries.filter(e=>e.type==='file').length;
  $('otherFilesButton').classList.toggle('hidden',extra===0);
  $('otherCount').textContent=extra;
  updateSelectionUI();
  document.querySelectorAll('.category').forEach(btn=>btn.classList.toggle('active',btn.dataset.category===mode));
  document.querySelectorAll('#categoryMenu [data-category]').forEach(button=>{
    if(button.dataset.category===mode)button.setAttribute('aria-current','true');
    else button.removeAttribute('aria-current');
  });

  const container=$('entries');container.replaceChildren();
  if(!visible.length){const p=document.createElement('p');p.className='empty';if(term||inCategory){p.textContent=term?'Ничего не найдено.':'Здесь пока пусто.';}else{p.append(document.createTextNode('Помойка пустая.'),document.createElement('br'),document.createTextNode('Добавьте что-нибудь.'));}container.append(p);return;}
  for(const entry of visible){
    const row=document.createElement('article');row.className='entry';row.dataset.entryId=String(entry.id);
    row.classList.toggle('selection-mode',state.selecting);
    row.classList.toggle('is-selected',selectedIds.has(entry.id));
    const slide=document.createElement('div');slide.className='entry-slide';
    const swipeDelete=document.createElement('button');swipeDelete.type='button';swipeDelete.className='swipe-delete';
    swipeDelete.setAttribute('aria-label','Удалить: '+recordName(entry));swipeDelete.title='Удалить запись';
    swipeDelete.innerHTML='<img src="./trash-swipe.png" alt="" aria-hidden="true">';
    swipeDelete.addEventListener('click',()=>deleteSwipedEntry(entry.id,row));
    const swipeFavorite=document.createElement('button');swipeFavorite.type='button';swipeFavorite.className='swipe-favorite';
    const favoriteAction=entry.favorite?'Убрать из избранного':'В избранное';
    swipeFavorite.title=favoriteAction;
    swipeFavorite.setAttribute('aria-label',favoriteAction+': '+recordName(entry));
    swipeFavorite.setAttribute('aria-pressed',String(Boolean(entry.favorite)));
    swipeFavorite.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2.8 2.8 5.9 6.5.8-4.8 4.5 1.3 6.4-5.8-3.2-5.8 3.2 1.3-6.4-4.8-4.5 6.5-.8Z"/></svg>';
    swipeFavorite.addEventListener('click',()=>setFavoriteFromSwipe(entry,row));
    for(const action of [swipeDelete,swipeFavorite]){
      action.tabIndex=-1;
      action.setAttribute('aria-hidden','true');
    }
    const main=document.createElement('button');main.type='button';main.className='entry-main';main.setAttribute('aria-label','Открыть: '+recordName(entry));if(state.selecting)main.setAttribute('aria-pressed',String(selectedIds.has(entry.id)));
    main.addEventListener('click',()=>{
      if(state.selecting){toggleSelected(entry.id);return;}
      if(row.classList.contains('swipe-open')){setSwipeRow(row);return;}
      openViewer(entry.id);
    });
    if(!state.selecting)main.setAttribute('aria-keyshortcuts','ArrowRight ArrowLeft');
    const thumb=document.createElement('div');thumb.className='entry-thumb';
    if(entry.type==='image'&&entry.thumbnail instanceof Blob){
      const img=document.createElement('img');img.loading='lazy';const url=URL.createObjectURL(entry.thumbnail);thumbUrls.push(url);img.src=url;img.alt='';thumb.append(img);
    } else {
      thumb.append(svgFor(entry.type));
      // Вложение ранней версии без миниатюры — всё равно показываем само фото.
      if(entry.type==='image') readBlob(entry.id).then(blob=>{
        if(blob&&serial===renderCounter&&thumb.isConnected){const url=URL.createObjectURL(blob);thumbUrls.push(url);const img=document.createElement('img');img.loading='lazy';img.src=url;img.alt='';thumb.replaceChildren(img);}
      }).catch(()=>{});
    }
    const info=document.createElement('div');info.className='entry-info';
    const name=document.createElement('div');name.className='entry-name';name.textContent=recordName(entry);
    const meta=document.createElement('div');meta.className='entry-meta';meta.textContent=`${LABELS[entry.type]||'Файл'} · ${timeLabel(entry.created)}`;
    if(entry.pinOrder){
      const pin=document.createElement('span');
      pin.className='entry-pin';
      pin.title='Закреплено';
      pin.textContent='Закреплено';
      meta.prepend(pin);
    }
    info.append(name,meta);
    if(state.selecting){const marker=document.createElement('span');marker.className='selection-mark';marker.setAttribute('aria-hidden','true');main.append(marker);}
    main.append(thumb,info);
    const options=document.createElement('button');options.type='button';options.className='entry-options';options.textContent='⋯';options.setAttribute('aria-label','Действия с записью: '+recordName(entry));options.addEventListener('click',()=>openItemMenu(entry.id));
    slide.append(main);
    if(canCopyRecord(entry)){
      const copy=document.createElement('button');copy.type='button';copy.className='entry-copy';copy.title='Копировать';
      copy.setAttribute('aria-label','Копировать содержимое: '+recordName(entry));
      copy.innerHTML='<img src="./copy-icon.png" alt="" aria-hidden="true">';
      copy.addEventListener('click',()=>copyRecordFromTap(entry));
      slide.append(copy);
    }
    slide.append(options);
    row.append(swipeFavorite,swipeDelete,slide);
    if(!state.selecting)bindEntrySwipe(row);
    container.append(row);
  }
}
// Свайп только открывает кнопку. Запись меняется после нажатия.
const SWIPE_ACTION_WIDTH=62;
function paintSwipe(row,offset,animate){
  const slide=row.querySelector('.entry-slide');
  slide.style.transition=animate?'transform .20s ease':'none';
  slide.style.transform='translate3d('+offset+'px,0,0)';
  for(const action of slide.querySelectorAll('.entry-options,.entry-copy')){
    action.style.transition=animate?'opacity .20s ease':'none';
    action.style.opacity=String(1-Math.abs(offset)/SWIPE_ACTION_WIDTH);
  }
}

function setSwipeRow(row,direction=0){
  if(direction&&openSwipeRow&&openSwipeRow!==row)setSwipeRow(openSwipeRow);
  const previous=row.querySelector('.swipe-favorite:focus,.swipe-delete:focus');
  if(previous&&!direction)row.querySelector('.entry-main').focus({preventScroll:true});
  paintSwipe(row,direction*SWIPE_ACTION_WIDTH,true);
  row.classList.toggle('swipe-open',Boolean(direction));
  row.dataset.swipe=String(direction);
  for(const [selector,side] of [['.swipe-favorite',1],['.swipe-delete',-1]]){
    const action=row.querySelector(selector);
    const revealed=direction===side;
    action.tabIndex=revealed?0:-1;
    action.setAttribute('aria-hidden',String(!revealed));
  }
  if(direction)openSwipeRow=row;
  else if(openSwipeRow===row)openSwipeRow=null;
}

async function setFavoriteFromSwipe(entry,row){
  if(row.dataset.updating==='1')return;
  row.dataset.updating='1';
  const favorite=!entry.favorite;
  try{
    await updateRecord(entry.id,(current,store)=>{
      if(favorite)current.favorite=true;
      else delete current.favorite;
      store.put(current);
    });
    setSwipeRow(row);
    const restoreFocus=row.contains(document.activeElement);
    await refresh();
    if(restoreFocus){
      const replacement=Array.from($('entries').children).find(item=>item.dataset.entryId===String(entry.id));
      (replacement?.querySelector('.entry-main')||$('searchInput')).focus({preventScroll:true});
    }
    showToast(favorite?'Добавлено в избранное':'Убрано из избранного');
  }catch(error){
    row.dataset.updating='0';
    showToast('Не удалось изменить избранное');
  }
}

async function deleteSwipedEntry(id,row){
  if(row.dataset.deleting==='1')return;
  if(!state.entries.some(entry=>entry.id===id))return;
  row.dataset.deleting='1';
  const slide=row.querySelector('.entry-slide');
  slide.style.transition='transform .18s ease-out';
  slide.style.transform=`translate3d(-${row.getBoundingClientRect().width}px,0,0)`;
  try{
    await deleteRecords([id]);
    await new Promise(resolve=>setTimeout(resolve,180));
    await refresh();
    showToast('Запись удалена');
  }catch(error){
    row.dataset.deleting='0';
    setSwipeRow(row);
    showToast('Не удалось удалить запись');
  }
}
function bindEntrySwipe(row){
  let gesture=null;
  let suppressClickUntil=0;
  row.addEventListener('click',event=>{
    // iOS может послать click вслед за свайпом.
    if(Date.now()<suppressClickUntil && event.target.closest('.entry-slide')){
      event.preventDefault();event.stopImmediatePropagation();
    }
  },true);
  row.addEventListener('keydown',event=>{
    if(event.key==='Escape'&&row.classList.contains('swipe-open')){
      event.preventDefault();
      event.stopPropagation();
      setSwipeRow(row);
    }else if(event.target.matches('.entry-main')&&['ArrowRight','ArrowLeft'].includes(event.key)){
      event.preventDefault();
      const direction=event.key==='ArrowRight'?1:-1;
      setSwipeRow(row,direction);
      row.querySelector(direction===1?'.swipe-favorite':'.swipe-delete').focus();
    }
  });
  row.addEventListener('touchstart',event=>{
    if(event.touches.length!==1||event.target.closest('.swipe-favorite,.swipe-delete'))return;
    const finger=event.touches[0];
    if(openSwipeRow&&openSwipeRow!==row)setSwipeRow(openSwipeRow);
    gesture={x:finger.clientX,y:finger.clientY,lastX:finger.clientX,
      axis:null,direction:Number(row.dataset.swipe)||0};
  },{passive:true});
  row.addEventListener('touchmove',event=>{
    if(!gesture||event.touches.length!==1||row.dataset.deleting==='1'||row.dataset.updating==='1')return;
    const finger=event.touches[0];
    const dx=finger.clientX-gesture.x,dy=finger.clientY-gesture.y;
    gesture.lastX=finger.clientX;
    if(!gesture.axis){
      if(Math.abs(dx)<9&&Math.abs(dy)<9)return;
      gesture.axis=Math.abs(dx)>Math.abs(dy)*1.2?'horizontal':'vertical';
    }
    if(gesture.axis!=='horizontal')return;
    event.preventDefault();
    suppressClickUntil=Date.now()+450;
    const direction=gesture.direction;
    const base=direction*SWIPE_ACTION_WIDTH;
    const min=direction===1?0:-SWIPE_ACTION_WIDTH;
    const max=direction===-1?0:SWIPE_ACTION_WIDTH;
    paintSwipe(row,Math.max(min,Math.min(max,base+dx)),false);
  },{passive:false});
  row.addEventListener('touchend',event=>{
    if(!gesture)return;
    const g=gesture;gesture=null;
    if(g.axis!=='horizontal')return;
    const dx=(event.changedTouches[0]?.clientX??g.lastX)-g.x;
    if(g.direction)setSwipeRow(row,dx*g.direction<-20?0:g.direction);
    else setSwipeRow(row,Math.abs(dx)>28?Math.sign(dx):0);
  },{passive:true});
  row.addEventListener('touchcancel',()=>{
    if(!gesture)return;
    const {direction}=gesture;gesture=null;
    setSwipeRow(row,direction);
  },{passive:true});
}

function setMode(mode) {
  state.mode=mode;
  state.selecting=false;selectedIds.clear();bulkShareSerial++;bulkSharePayload=null;
  $('searchInput').value='';
  render();
}
function normalizedLink(value) {
  const text=String(value||'').trim();
  if(/\s/.test(text))return null;
  // Поддерживаем www.example.com и обычные http(s) ссылки, не меняя сохранённый текст.
  const candidate=/^www\./i.test(text)?'https://'+text:text;
  try {
    const url=new URL(candidate);
    if((url.protocol==='https:'||url.protocol==='http:') && url.hostname.includes('.') && !url.hostname.endsWith('.'))return url.href;
  } catch{}
  return null;
}
function detectTextType(value) {
  return normalizedLink(value)?'link':'text';
}
async function storeText(value) {
  const text=value.trim();
  const type=detectTextType(text);
  await saveRecord({id:newId(),created:Date.now(),type,title:'',text,originalName:'',mime:'',size:0,thumbnail:null});
  return type;
}

async function saveText(value) {
  const type=await storeText(value);
  await refresh();
  showToast(type==='link'?'Ссылка сохранена':'Текст сохранён');
}
function classifyFile(file) {
  const mime=(file.type||'').toLocaleLowerCase();
  const name=(file.name||'').toLocaleLowerCase();
  if(mime.startsWith('image/')||/\.(heic|heif|jpg|jpeg|png|webp|gif|bmp|avif)$/i.test(name))return 'image';
  if(mime.startsWith('video/')||/\.(mp4|mov|m4v|webm|avi|mkv)$/i.test(name))return 'video';
  if(mime.startsWith('text/')||/\.(txt|md|csv|json|xml|log)$/i.test(name))return 'text';
  return 'file';
}
function imageThumbnail(blob) {
  return new Promise(resolve=>{
    const url=URL.createObjectURL(blob),image=new Image();
    image.onload=()=>{
      try {
        const w=image.naturalWidth,h=image.naturalHeight;
        if(!w||!h){URL.revokeObjectURL(url);resolve(null);return;}
        const scale=Math.min(1,400/Math.max(w,h));
        const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(w*scale));canvas.height=Math.max(1,Math.round(h*scale));
        canvas.getContext('2d',{alpha:false}).drawImage(image,0,0,canvas.width,canvas.height);
        canvas.toBlob(result=>{URL.revokeObjectURL(url);resolve(result)},'image/jpeg',.78);
      }catch{URL.revokeObjectURL(url);resolve(null);}
    };
    image.onerror=()=>{URL.revokeObjectURL(url);resolve(null);};
    image.src=url;
  });
}
async function storeFile(file,created=Date.now()) {
  const type=classifyFile(file);
  const thumbnail=type==='image'&&file.size?await imageThumbnail(file):null;
  const entry={id:newId(),created,type,title:'',text:'',originalName:file.name||'Без названия',mime:file.type||'',size:file.size,thumbnail};
  await saveRecord(entry,file);
}

async function saveFiles(files) {
  let saved=0,lastError;
  for(const [index,file] of files.entries()){
    try{await storeFile(file,Date.now()+index);saved++;}
    catch(error){lastError=error;console.error('Ошибка сохранения файла:',error);}
  }
  if(!files.length)return;
  if(!saved){showToast(getErrorMessage(lastError));return;}
  await refresh();
  if(saved<files.length)showToast('Сохранено файлов: '+saved+' из '+files.length);
  else showToast(saved===1?'Файл сохранён':'Сохранено файлов: '+saved);
}

// Передача файлов наружу происходит ТОЛЬКО по нажатию пользователя через меню iOS.
function inferFileMime(record) {
  if (record.mime && record.mime !== 'application/octet-stream') return record.mime;
  const extension=(record.originalName||'').split('.').pop().toLowerCase();
  return ({mp3:'audio/mpeg',m4a:'audio/mp4',aac:'audio/aac',wav:'audio/wav',flac:'audio/flac',ogg:'audio/ogg',
    mp4:'video/mp4',mov:'video/quicktime',m4v:'video/x-m4v',jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',
    heic:'image/heic',heif:'image/heif',webp:'image/webp',gif:'image/gif',pdf:'application/pdf'})[extension] || 'application/octet-stream';
}
function recordIsAudio(record) {
  return Boolean(record && (inferFileMime(record).startsWith('audio/') || /\.(mp3|m4a|aac|wav|flac|ogg)$/i.test(record.originalName||'')));
}
function shareablePayload(record, blob) {
  if (record.type==='link') {
    const url=normalizedLink(recordText(record));
    return url?{url}:{text:recordText(record)};
  }
  if (record.type==='text' && recordText(record)) return {text:recordText(record)};
  if (!(blob instanceof Blob)) return null;
  const filename=record.originalName||'Сохранённый файл';
  const file=new File([blob],filename,{type:inferFileMime(record),lastModified:Date.now()});
  return {files:[file]};
}
function shareFromTap(payload) {
  // Нельзя ждать IndexedDB перед navigator.share(): iOS может потерять жест пользователя.
  if (!payload || typeof navigator.share!=='function'){
    showToast('Системное меню «Поделиться» недоступно.');return;
  }
  try {
    if (payload.files && typeof navigator.canShare==='function' && !navigator.canShare({files:payload.files})){
      showToast('iOS не позволяет поделиться этим файлом.');return;
    }
    Promise.resolve(navigator.share(payload)).catch(error=>{
      if(error?.name==='AbortError')return;
      console.info('Не удалось открыть меню Share:',error?.name);
      showToast('Не удалось открыть меню «Поделиться».');
    });
  }catch(error){
    console.info('Ошибка Share:',error?.name);
    showToast('Не удалось открыть меню «Поделиться».');
  }
}
function openItemMenu(id) {
  const entry=state.entries.find(r=>r.id===id);if(!entry)return;
  state.currentId=id;
  $('itemMenuTitle').textContent=recordName(entry);
  $('menuPin').textContent=entry.pinOrder?'Открепить':'Закрепить';
  const sizeLabel=$('itemMenuSize');
  const hasAttachment=Boolean(entry.originalName)||Number(entry.size)>0;
  sizeLabel.textContent=hasAttachment?formatBytes(Number(entry.size)):'';
  sizeLabel.classList.toggle('hidden',!hasAttachment);
  $('menuCopy').classList.toggle('hidden',!canCopyRecord(entry));
  const serial=++menuShareSerial;
  const button=$('menuShare');
  if(entry.type==='link'||(entry.type==='text'&&recordText(entry))){
    menuSharePayload=shareablePayload(entry,null);
    button.disabled=false;
    button.textContent='Поделиться';
  }else{
    menuSharePayload=null;
    button.disabled=true;
    button.textContent='Поделиться (подготовка…)';
    readBlob(id).then(blob=>{
      if(serial!==menuShareSerial || state.currentId!==id)return;
      menuSharePayload=shareablePayload(entry,blob);
      button.disabled=!menuSharePayload;
      button.textContent='Поделиться';
      if(!menuSharePayload)showToast('Файл не найден в локальном хранилище.');
    }).catch(()=>{
      if(serial!==menuShareSerial)return;
      button.disabled=true;
      button.textContent='Поделиться недоступно';
    });
  }
  showDialog('itemMenu');
}
function startRename(id){
  const entry=state.entries.find(r=>r.id===id);if(!entry)return;
  state.renameId=id;
  $('renameInput').value=recordName(entry);
  showDialog('renameDialog');
}
function viewerButton(text,onClick){const button=document.createElement('button');button.type='button';button.textContent=text;button.addEventListener('click',onClick);return button;}
async function openViewer(id) {
  const record=state.entries.find(r=>r.id===id);if(!record)return;
  releaseViewer();
  $('viewerTitle').textContent=recordName(record);
  const body=$('viewerBody'),buttons=$('viewerActions');body.replaceChildren();buttons.replaceChildren();
  let sharePayload=null;
  if(record.type==='link'){
    const address=recordText(record);
    const url=normalizedLink(address);
    if(url){
      const anchor=document.createElement('a');anchor.textContent=address;anchor.href=url;anchor.rel='noopener noreferrer';anchor.target='_blank';body.append(anchor);
    }else{
      body.textContent=address;
    }
    sharePayload=shareablePayload(record,null);
  }else if(record.type==='text'&&recordText(record)){
    const content=document.createElement('div');content.className='text-preview';content.textContent=recordText(record);body.append(content);
    sharePayload=shareablePayload(record,null);
  }else{
    try{
      const file=await readBlob(id);
      if(!file){showToast('Не удалось открыть вложение.');return;}
      const mime=inferFileMime(record);
      // Для старых MP3 без MIME Safari нужна подсказка audio/mpeg.
      const displayBlob=(recordIsAudio(record) && !file.type)?new Blob([file],{type:mime}):file;
      viewerUrl=URL.createObjectURL(displayBlob);
      if(record.type==='image'){
        const img=document.createElement('img');img.src=viewerUrl;img.alt=recordName(record);body.append(img);
      }else if(record.type==='video'){
        const video=document.createElement('video');video.src=viewerUrl;video.controls=true;video.playsInline=true;video.preload='metadata';body.append(video);
      }else if(recordIsAudio(record)){
        const audio=document.createElement('audio');audio.src=viewerUrl;audio.controls=true;audio.preload='metadata';audio.setAttribute('aria-label','Аудиоплеер: '+recordName(record));body.append(audio);
      }else if(record.type==='text'&&file.size<2*1024*1024){
        const content=document.createElement('div');content.className='text-preview';content.textContent=await file.text();body.append(content);
      }else{
        const description=document.createElement('div');description.className='file-description';description.textContent=record.originalName||'Файл';body.append(description);
      }
      sharePayload=shareablePayload(record,file);
    }catch(error){console.error(error);showToast('Не удалось прочитать файл.');return;}
  }
  // В просмотре строго две кнопки и в указанном порядке. Другие действия доступны в меню «⋯».
  buttons.append(viewerButton('Переименовать',()=>{closeDialog('viewer');startRename(id)}));
  buttons.append(viewerButton('Поделиться',()=>shareFromTap(sharePayload)));
  if(canCopyRecord(record)){
    const copy=viewerButton('',()=>copyRecordFromTap(record));
    copy.classList.add('viewer-copy');copy.setAttribute('aria-label','Копировать содержимое');copy.title='Копировать';
    copy.innerHTML='<img src="./copy-icon.png" alt="" aria-hidden="true">';
    buttons.append(copy);
  }
  showDialog('viewer');
}
function formatBytes(n){
  if(n<1024)return `${n} Б`;
  if(n<1048576)return `${(n/1024).toFixed(n<10240?1:0)} КБ`;
  if(n<1073741824)return `${(n/1048576).toFixed(1)} МБ`;
  return `${(n/1073741824).toFixed(2)} ГБ`;
}
async function copyValue(value){
  if(!navigator.clipboard?.writeText){showToast('Копирование недоступно в этом браузере.');return;}
  try{await navigator.clipboard.writeText(value);showToast('Скопировано');}catch{showToast('Не удалось скопировать');}
}

// Копирование запускается непосредственно жестом пользователя.
// WebKit гарантирует формат image/png, но не произвольные файлы PDF, MP3, MOV.
function copyRecordFromTap(record){
  if(!canCopyRecord(record))return;
  // При повторном нажатии старый toast исчезает сразу, даже если
  // копирование изображения ещё обрабатывается асинхронно.
  clearTimeout(toastTimeout);
  const toast=$('toast');
  toast.style.transition='none';
  toast.classList.remove('show');
  toast.getBoundingClientRect();
  toast.style.transition='';
  if(record.type==='link' || record.type==='text'){
    copyValue(recordText(record));return;
  }
  // На iOS надёжно поддерживается формат PNG; другие файлы — через «Поделиться».
  const promise=readBlob(record.id).then(blob=>{
    if(!blob)throw new Error('Missing file');
    return convertToClipboardPNG(blob);
  });
  writeBinaryClipboard('image/png',promise);
}
function writeBinaryClipboard(mime,promise){
  // Вызываем write синхронно, а Blob передаём в виде Promise: это важно для iOS.
  try{
    const item=new ClipboardItem({[mime]:promise});
    Promise.resolve(navigator.clipboard.write([item])).then(()=>showToast('Скопировано')).catch(error=>{
      console.info('Clipboard write:',error?.name);
      showToast('iOS не позволяет скопировать этот файл');
    });
  }catch(error){
    console.info('ClipboardItem:',error?.name);
    showToast('iOS не позволяет скопировать этот файл');
  }
}
async function convertToClipboardPNG(blob){
  if(blob.type==='image/png')return blob;
  const url=URL.createObjectURL(blob);
  try{
    const image=new Image();
    await new Promise((resolve,reject)=>{
      image.onload=resolve;image.onerror=reject;image.src=url;
    });
    if(!image.naturalWidth||!image.naturalHeight)throw new Error('Image decode failed');
    const scale=Math.min(1,4096/Math.max(image.naturalWidth,image.naturalHeight));
    const canvas=document.createElement('canvas');
    canvas.width=Math.round(image.naturalWidth*scale);
    canvas.height=Math.round(image.naturalHeight*scale);
    canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);
    const png=await new Promise((resolve,reject)=>canvas.toBlob(result=>result?resolve(result):reject(new Error('No PNG')),'image/png'));
    return png;
  }finally{URL.revokeObjectURL(url);}
}

function updateSelectionUI(){
  const selecting=state.selecting;
  $('selectionToggle').textContent=selecting?'Отмена':'Выбор';
  $('selectionToggle').setAttribute('aria-pressed',String(selecting));
  $('selectionBar').classList.toggle('hidden',!selecting);
  $('selectionBar').closest('.bottom-actions').classList.toggle('selecting',selecting);
  $('selectionCount').textContent='Выбрано: '+selectedIds.size;
  $('selectionDelete').disabled=selectedIds.size===0;
  // Не меняем состояние/надпись этой кнопки при каждом изменении выбора:
  // отключение и замена "Поделиться" на "Подготовка…" вызывали мигание в iOS.
  $('selectionShare').disabled=selectedIds.size===0;
  $('clearCategoryButton').disabled=selecting;
}
function toggleSelectionMode(){
  state.selecting=!state.selecting;
  selectedIds.clear();bulkSharePayload=null;bulkShareSerial++;
  render();
}
function toggleSelected(id){
  if(!state.selecting)return;
  if(selectedIds.has(id))selectedIds.delete(id);else selectedIds.add(id);
  // Не перестраиваем DOM: иначе мигают миниатюры и SVG на каждой отметке.
  for(const row of $('entries').querySelectorAll('.entry[data-entry-id]')){
    if(row.dataset.entryId===String(id)){
      row.classList.toggle('is-selected',selectedIds.has(id));
      const button=row.querySelector('.entry-main');
      if(button)button.setAttribute('aria-pressed',String(selectedIds.has(id)));
      break;
    }
  }
  bulkSharePayload=null;bulkShareSerial++;
  updateSelectionUI();
  if(selectedIds.size)prepareBulkShare();
}
async function buildBulkShare(ids){
  const records=ids.map(id=>state.entries.find(record=>record.id===id)).filter(Boolean);
  if(!records.length)return null;
  const files=[],textParts=[];
  for(const record of records){
    if(record.type==='link' || (record.type==='text'&&recordText(record))){
      textParts.push(recordText(record));
    }else{
      const blob=await readBlob(record.id);
      if(!(blob instanceof Blob))throw new Error('Missing attachment '+record.id);
      files.push(new File([blob],record.originalName||'Файл',{type:inferFileMime(record)}));
    }
  }
  if(!files.length)return {text:textParts.join('\n\n')};
  if(textParts.length){
    files.push(new File([textParts.join('\n\n')],'Текст и ссылки.txt',{type:'text/plain'}));
  }
  return {files};
}
async function prepareBulkShare(){
  const serial=++bulkShareSerial;
  const ids=[...selectedIds];
  try{
    const payload=await buildBulkShare(ids);
    if(serial!==bulkShareSerial||!state.selecting)return;
    bulkSharePayload=payload;
    updateSelectionUI();
  }catch(error){
    if(serial!==bulkShareSerial)return;
    bulkSharePayload=null;
    updateSelectionUI();
    showToast('Не удалось подготовить выбранные файлы');
  }
}
async function deleteSelected(){
  if(!state.selecting||!selectedIds.size)return;
  const ids=[...selectedIds];
  const originNotice=state.mode==='favorites'?'\nОни также исчезнут из исходных категорий.':'';
  if(!confirm(`Удалить выбранные записи (${ids.length})?${originNotice}\nДействие отменить нельзя.`))return;
  try{
    await deleteRecords(ids);
    state.selecting=false;selectedIds.clear();bulkShareSerial++;bulkSharePayload=null;
    await refresh();
    showToast('Выбранные записи удалены');
  }catch(error){showToast('Не удалось удалить выбранные записи');}
}

async function deleteOne(id){
  const record=state.entries.find(r=>r.id===id);if(!record)return;
  const originNotice=state.mode==='favorites'?'\nЗапись также исчезнет из исходной категории.':'';
  if(!confirm(`Удалить «${recordName(record)}»?${originNotice}`))return;
  try{await deleteRecords([id]);await refresh();showToast('Запись удалена');}catch{showToast('Ошибка удаления');}
}
async function deleteCategory(){
  if(state.mode==='favorites')return;
  const type=state.mode,records=state.entries.filter(r=>r.type===type);
  if(!records.length){showToast('Категория пуста');return;}
  const label=`«${CATEGORY_TITLES[type]}»`;
  if(!confirm(`Удалить все записи из категории ${label} (${records.length})?\nДействие отменить нельзя.`))return;
  try{await deleteRecords(records.map(r=>r.id));await refresh();showToast('Категория очищена');}catch{showToast('Ошибка удаления');}
}
async function deleteEverything(){
  closeDialog('appMenu');
  if(!state.entries.length){showToast('Помойка уже пустая');return;}
  if(!confirm(`Удалить вообще все записи (${state.entries.length})? Фото, видео, ссылки и текст исчезнут без возможности восстановления.`))return;
  try{await clearAllRecords();setMode('home');await refresh();showToast('Помойка очищена');}catch{showToast('Ошибка удаления');}
}
// Читаем системный буфер сразу в обработчике кнопки (iOS показывает свою плашку Paste).
// В Safari документирован доступ к image/png и текстовым форматам. Форматы из «Фото»
// иногда не передаются WebKit — их невозможно извлечь из обычной PWA принудительно.
const CLIPBOARD_BINARY_EXTENSIONS={
  'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif',
  'image/heic':'heic','image/heif':'heif','image/avif':'avif','image/tiff':'tiff',
  'video/mp4':'mp4','video/quicktime':'mov','audio/mpeg':'mp3','audio/mp4':'m4a',
  'application/pdf':'pdf','application/zip':'zip','application/json':'json'
};
function clipboardBinaryMime(type){
  return /^(image|video|audio)\//i.test(type)||
    /^application\/(pdf|zip|octet-stream|json|msword|vnd\.)/i.test(type);
}
function fileFromClipboardBlob(blob,mime,index){
  const type=(mime||blob.type||'application/octet-stream').toLowerCase();
  const ext=CLIPBOARD_BINARY_EXTENSIONS[type] || type.split('/')[1]?.replace(/[^a-z0-9]+/gi,'-') || 'bin';
  return new File([blob],`Из буфера${index?'-'+(index+1):''}.${ext}`,{type});
}
function embeddedImageFromHTML(markup,index){
  const html=document.createElement('template');
  html.innerHTML=markup;
  // Только встроенные data: картинки: без сетевых обращений и загрузки чужих URLs.
  const elements=html.content.querySelectorAll('img[src^="data:image/"]');
  for(const image of elements){
    const src=image.getAttribute('src')||'';
    if(src.length>40_000_000)continue;
    const match=/^data:(image\/[a-z0-9.+-]+)(?:;[^,]*)?;base64,([a-z0-9+/=\s]+)$/i.exec(src);
    if(!match)continue;
    try{
      const raw=atob(match[2].replace(/\s/g,''));
      const bytes=new Uint8Array(raw.length);
      for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
      return fileFromClipboardBlob(new Blob([bytes],{type:match[1]}),match[1],index);
    }catch(error){console.info('Clipboard embedded image:',error?.name);}
  }
  return null;
}
async function importClipboard(){
  // Вызов read() синхронно из клика важен для разрешения iOS Paste.
  const clipboard=navigator.clipboard;
  if(!clipboard){showToast('Формат буфера не поддерживается');return;}
  try{
    if(typeof clipboard.read==='function'){
      const items=await clipboard.read();
      if(!items.length){showToast('Пустой буфер');return;}
      const materials=[];
      let unreadable=0;
      for(const [index,item] of items.entries()){
        const types=Array.from(item.types||[]);
        // Важно: сначала фактическая картинка, потом текст/HTML. Safari может
        // отдавать одну фотографию одновременно в нескольких представлениях.
        const binaryTypes=types.filter(clipboardBinaryMime)
          .sort((a,b)=>(a.toLowerCase()==='image/png'? -1:0)-(b.toLowerCase()==='image/png'?-1:0));
        let handled=false;
        for(const mime of binaryTypes){
          try{
            const blob=await item.getType(mime);
            if(!(blob instanceof Blob)||!blob.size)continue;
            materials.push(fileFromClipboardBlob(blob,mime,index));
            handled=true;break;
          }catch(error){console.info('Clipboard binary:',mime,error?.name);}
        }
        if(handled)continue;
        // Если WebKit не открыл бинарный формат, проверяем встроенное изображение
        // в HTML ДО текстового описания (в том числе если есть обычный text/plain).
        if(types.includes('text/html')){
          try{
            const html=await (await item.getType('text/html')).text();
            const embedded=embeddedImageFromHTML(html,index);
            if(embedded){materials.push(embedded);continue;}
          }catch(error){console.info('Clipboard HTML:',error?.name);}
        }
        for(const mime of ['text/plain','text/uri-list','text/html']){
          if(!types.includes(mime))continue;
          try{
            let value=await (await item.getType(mime)).text();
            if(mime==='text/html'){
              const html=document.createElement('template');
              html.innerHTML=value;
              value=html.content.textContent.trim()||html.content.querySelector('a[href]')?.getAttribute('href')||'';
            }
            if(mime==='text/uri-list'){
              const urls=value.split(/\r?\n/).map(line=>line.trim()).filter(line=>line&&!line.startsWith('#'));
              if(urls.length&&urls.every(normalizedLink)){
                materials.push(...urls);handled=true;break;
              }
              value='';
            }
            if(value.trim()){materials.push(value);handled=true;break;}
          }catch(error){console.info('Clipboard text:',mime,error?.name);}
        }
        if(!handled)unreadable++;
      }
      if(!materials.length){showToast('Формат буфера не поддерживается');return;}
      let saved=0,lastType,lastError;
      for(const material of materials){
        try{
          if(typeof material==='string')lastType=await storeText(material);
          else{await storeFile(material);lastType='file';}
          saved++;
        }catch(error){lastError=error;console.error('Ошибка импорта из буфера:',error);}
      }
      if(!saved){showToast(getErrorMessage(lastError));return;}
      await refresh();
      const total=materials.length+unreadable;
      if(saved<total)showToast('Сохранено из буфера: '+saved+' из '+total);
      else if(saved>1)showToast('Сохранено из буфера: '+saved);
      else showToast({link:'Ссылка сохранена',text:'Текст сохранён',file:'Файл сохранён'}[lastType]);
      return;
    }
    if(typeof clipboard.readText==='function'){
      const value=await clipboard.readText();
      if(value.trim()){await saveText(value);return;}
      showToast('Пустой буфер');return;
    }
    showToast('Формат буфера не поддерживается');
  }catch(error){
    if(error?.name==='AbortError')return;
    if(error?.name==='NotAllowedError'){showToast('Нет доступа к буферу');return;}
    if(error?.name==='NotFoundError'){showToast('Формат буфера не поддерживается');return;}
    console.info('Clipboard read:',error?.name);
    showToast('Не удалось прочитать буфер');
  }
}
function bindEvents(){
  document.querySelectorAll('.category').forEach(button=>button.addEventListener('click',()=>setMode(state.mode===button.dataset.category?'home':button.dataset.category)));
  $('categoryMenuButton').addEventListener('click',()=>showDialog('categoryMenu'));
  $('categoryMenu').querySelectorAll('[data-category]').forEach(button=>button.addEventListener('click',()=>{
    closeDialog('categoryMenu');
    setMode(button.dataset.category);
  }));
  $('otherFilesButton').addEventListener('click',()=>setMode('file'));
  $('backButton').addEventListener('click',()=>setMode('home'));
  $('moreButton').addEventListener('click',()=>setMode('all'));
  $('searchInput').addEventListener('input',()=>{
    clearTimeout(searchTimeout);
    searchTimeout=setTimeout(render,120);
  });
  $('clearCategoryButton').addEventListener('click',deleteCategory);
  $('selectionToggle').addEventListener('click',toggleSelectionMode);
  $('selectionShare').addEventListener('click',()=>{
    if(!selectedIds.size)return;
    if(bulkSharePayload)shareFromTap(bulkSharePayload);
    else showToast('Файлы ещё подготавливаются');
  });
  $('selectionDelete').addEventListener('click',deleteSelected);
  const themeToggle=$('themeToggle');
  themeToggle.setAttribute('aria-checked',String(document.documentElement.dataset.theme==='light'));
  themeToggle.addEventListener('click',()=>{
    const light=document.documentElement.dataset.theme!=='light';
    applyTheme(light);
    try{localStorage.setItem(THEME_KEY,light?'light':'dark');}
    catch{showToast('Не удалось запомнить тему');}
  });
  $('appMenuButton').addEventListener('click',()=>showDialog('appMenu'));
  $('appDeleteAll').addEventListener('click',deleteEverything);
  // Запускаем системный file picker непосредственно из нажатия — без промежуточного окна.
  $('attachButton').addEventListener('click',()=>$('filesInput').click());
  $('filesInput').addEventListener('change',async e=>{const files=Array.from(e.target.files);e.target.value='';await saveFiles(files)});
  $('renameForm').addEventListener('submit',async event=>{
    event.preventDefault();const title=$('renameInput').value.trim();if(!title)return;
    try{await renameRecord(state.renameId,title);closeDialog('renameDialog');await refresh();showToast('Название изменено');}catch{showToast('Ошибка переименования');}
  });
  $('menuRename').addEventListener('click',()=>{const id=state.currentId;closeDialog('itemMenu');startRename(id)});
  $('menuPin').addEventListener('click',async ()=>{
    const entry=state.entries.find(record=>record.id===state.currentId);
    closeDialog('itemMenu');
    if(!entry)return;
    const pinned=!entry.pinOrder;
    try{
      await setPinned(entry.id,pinned);
      await refresh();
      showToast(pinned?'Запись закреплена':'Запись откреплена');
    }catch(error){showToast('Не удалось изменить закрепление');}
  });
  $('menuDelete').addEventListener('click',()=>{const id=state.currentId;closeDialog('itemMenu');deleteOne(id)});
  $('menuShare').addEventListener('click',()=>{const payload=menuSharePayload;closeDialog('itemMenu');shareFromTap(payload);});
  $('menuCopy').addEventListener('click',()=>{
    const entry=state.entries.find(r=>r.id===state.currentId);
    closeDialog('itemMenu');
    if(entry)copyRecordFromTap(entry);
  });
  $('clipboardButton').addEventListener('click',importClipboard);
  const quickText=$('quickText'),quickSave=$('quickTextSave');
  let savingDraft=false;
  const resizeQuickText=()=>{
    quickSave.disabled=savingDraft||!quickText.value.trim();
    quickText.style.height='auto';
    quickText.style.height=Math.min(quickText.scrollHeight,116)+'px';
  };
  quickText.addEventListener('input',resizeQuickText);
  quickText.addEventListener('keydown',event=>{
    if(event.key==='Enter'&&(event.metaKey||event.ctrlKey)){
      event.preventDefault();$('quickTextForm').requestSubmit();
    }
  });
  $('quickTextForm').addEventListener('submit',async event=>{
    event.preventDefault();
    const value=quickText.value;
    if(savingDraft||!value.trim())return;
    savingDraft=true;
    quickSave.disabled=true;
    try{
      await saveText(value);
      if(quickText.value===value){
        quickText.value='';
        quickText.blur();
      }
    }catch(error){console.error(error);showToast(getErrorMessage(error));}
    finally{savingDraft=false;resizeQuickText();}
  });
  resizeQuickText();
  document.querySelectorAll('[data-close]').forEach(button=>button.addEventListener('click',()=>closeDialog(button.dataset.close)));
  // Закрываем модальные окна обычным нажатием по затемнённой области, как в настройках.
  document.querySelectorAll('dialog').forEach(dialog=>dialog.addEventListener('click',event=>{
    if(event.target===dialog)closeDialog(dialog.id);
  }));
  $('viewer').addEventListener('close',()=>{const player=$('viewerBody').querySelector('video,audio');if(player)player.pause();releaseViewer();$('viewerBody').replaceChildren();$('viewerActions').replaceChildren();});
  window.addEventListener('pagehide',()=>{releaseThumbs();releaseViewer();});
}
async function main(){
  bindEvents();
  try{state.db=await openDB();await refresh();}
  catch(error){console.error(error);$('entries').replaceChildren();const p=document.createElement('p');p.className='empty';p.textContent='Не удалось открыть локальную память приложения. Проверь настройки Safari.';$('entries').append(p);}
  if('serviceWorker' in navigator)navigator.serviceWorker.register('./sw.js',{scope:'./'}).catch(error=>console.info('Service Worker:',error?.message));
}
document.addEventListener('DOMContentLoaded',main,{once:true});
