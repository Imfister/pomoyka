'use strict';

// Данные — только в IndexedDB на данном устройстве. Никакого сетевого API.
const DB_NAME = 'pomoyka-local';
const DB_VERSION = 3;
const ENTRY_STORE = 'entries';
const BLOB_STORE = 'blobs';
const CATEGORY_STORE = 'categories';
const CATEGORY_LAYOUT_ID = '@layout';
const DEFAULT_CATEGORIES = ['link','image','video','text','favorites','file'];
const RECENT_LIMIT = 4;
const TRASH_RETENTION_MS = 3*24*60*60*1000;
const LABELS = {link:'Ссылка', image:'Фото', video:'Видео', text:'Текст', file:'Файл'};
const CATEGORY_TITLES = {link:'Ссылки',image:'Фото',video:'Видео',text:'Текст',file:'Другие файлы',favorites:'Избранное'};
const ICONS = {
  link: '<path d="M10 13.5l4-4M8.5 16.25H7a4.5 4.5 0 0 1 0-9h3M15.5 7.75H17a4.5 4.5 0 0 1 0 9h-3"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.6" r="1.7"/><path d="M4 17l5.1-5 4.2 3.8 2.2-2.1 4.5 4.7"/>',
  video: '<rect x="3" y="7" width="18" height="14" rx="2"/><path d="M3 7l1-4h16l1 4M9 3l-2 4m8-4l-2 4M3 11h18"/>',
  text: '<path d="M6 3h9l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z"/><path d="M14.5 3v5h4.5M8.5 12h7M8.5 16h5"/>',
  file: '<path d="M7 3h7l5 5v13H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/><path d="M14 3v5h5"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  star: '<path d="m12 2.8 2.8 5.9 6.5.8-4.8 4.5 1.3 6.4-5.8-3.2-5.8 3.2 1.3-6.4-4.8-4.5 6.5-.8Z"/>',
  heart: '<path d="M12 20 4.5 12.5a4.8 4.8 0 0 1 6.8-6.8l.7.7.7-.7a4.8 4.8 0 0 1 6.8 6.8Z"/>'
};
const CATEGORY_ICONS = {folder:'Папка',star:'Звезда',heart:'Сердце',link:'Ссылка',image:'Фото',video:'Видео',text:'Заметка',file:'Файл'};

const $ = id => document.getElementById(id);
const state = {db:null, entries:[], trash:[], categories:[], mode:'home', searching:false, currentId:null, renameId:null, selecting:false};
let categoryLayout={id:CATEGORY_LAYOUT_ID,order:[]};
const categoryTiles=new Map();
const selectedIds=new Set();
let bulkSharePayload=null;
let bulkShareSerial=0;
const photoThumbs = new Map();
let viewerUrl = null;
let viewedTrashId=null;
let toastTimeout;
let openSwipeRow=null;
let menuSharePayload=null;
let menuShareSerial=0;
let searchTimeout;
let midnightTimer;
let trashTimer;
let refreshSerial=0;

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
  toast.textContent=t(message);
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
      if (!database.objectStoreNames.contains(CATEGORY_STORE)) database.createObjectStore(CATEGORY_STORE,{keyPath:'id'});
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
    request.onsuccess=()=>{
      const database=request.result;
      database.onversionchange=()=>{
        database.close();
        showToast('Обновите страницу для новой версии');
      };
      resolve(database);
    };
    request.onerror=()=>reject(request.error);
    request.onblocked=()=>showToast('Закройте другие окна «Помойки» для обновления');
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
const readCategories=()=>txRun([CATEGORY_STORE],'readonly',tx=>tx.objectStore(CATEGORY_STORE).getAll());
function orderedCategoryIds(){
  const known=[...DEFAULT_CATEGORIES,...state.categories.map(category=>category.id)];
  return [...new Set([...categoryLayout.order,...known])].filter(id=>known.includes(id));
}
function categoryTitle(id){
  const category=state.categories.find(item=>item.id===id);
  return category?.title||(CATEGORY_TITLES[id]&&t(CATEGORY_TITLES[id]));
}
function saveRecord(entry,blob) {
  return txRun([ENTRY_STORE,BLOB_STORE],'readwrite',tx=>{
    tx.objectStore(ENTRY_STORE).put(entry);
    if (blob) tx.objectStore(BLOB_STORE).put({id:entry.id,blob});
  });
}
function updateRecord(id,change) {
  return updateRecords([id],change);
}
function updateRecords(ids,change) {
  return txRun([ENTRY_STORE],'readwrite',tx=>{
    const store=tx.objectStore(ENTRY_STORE);
    for(const id of ids){
      const request=store.get(id);
      request.onsuccess=()=>{
        if(request.result)change(request.result,store);
      };
    }
  });
}
function renameRecord(id,title) {
  return updateRecord(id,(entry,store)=>{
    entry.title=title;
    store.put(entry);
  });
}
function belongsToCategory(entry,id){
  if(id==='favorites')return Boolean(entry.favorite);
  if(id===entry.type)return !entry.hideTypeCategory;
  return entry.categoryIds?.includes(id)??false;
}

function setCategoryMembership(entry,id,included){
  if(id==='favorites'){
    if(included)entry.favorite=true;
    else delete entry.favorite;
  }else if(id===entry.type){
    if(included)delete entry.hideTypeCategory;
    else entry.hideTypeCategory=true;
  }else{
    const categories=new Set(entry.categoryIds);
    if(included)categories.add(id);
    else categories.delete(id);
    if(categories.size)entry.categoryIds=[...categories];
    else delete entry.categoryIds;
  }
}

function hasOtherCategories(entry,mode){
  return Object.keys(CATEGORY_TITLES).some(id=>id!==mode&&belongsToCategory(entry,id))||
    Boolean(entry.categoryIds?.some(id=>id!==mode));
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
function moveRecordsToTrash(ids,category) {
  const deletedAt=Date.now();
  return updateRecords(ids,(entry,store)=>{
    if(entry.deletedAt||(category&&!belongsToCategory(entry,category)))return;
    entry.deletedAt=deletedAt;
    store.put(entry);
  });
}

function purgeTrash(records) {
  return txRun([ENTRY_STORE,BLOB_STORE],'readwrite',tx=>{
    const entries=tx.objectStore(ENTRY_STORE),blobs=tx.objectStore(BLOB_STORE);
    for(const {id,deletedAt} of records){
      const request=entries.get(id);
      request.onsuccess=()=>{
        // Запись могли восстановить или снова удалить из другой вкладки.
        if(!deletedAt||request.result?.deletedAt!==deletedAt)return;
        entries.delete(id);
        blobs.delete(id);
      };
    }
  });
}

function recordName(entry) {
  return entry.title || entry.originalName || (entry.type==='link'?(entry.text||entry.content):'') ||
    (entry.type==='text'?String(entry.text||entry.content||'').trim().split('\n')[0].slice(0,70):'') || t('Без названия');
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
function timeLabel(timestamp,now=new Date()) {
  const date=new Date(timestamp);
  const midnight=new Date(now.getFullYear(),now.getMonth(),now.getDate()).getTime();
  const yesterday=new Date(now.getFullYear(),now.getMonth(),now.getDate()-1).getTime();
  const locale=LOCALES[document.documentElement.lang];
  const clock=date.toLocaleTimeString(locale,{hour:'2-digit',minute:'2-digit'});
  if(timestamp>=midnight)return t('Сегодня, {time}',{time:clock});
  if(timestamp>=yesterday)return t('Вчера, {time}',{time:clock});
  return date.toLocaleDateString(locale)+', '+clock;
}
function updateDayLabels() {
  clearTimeout(midnightTimer);
  const now=new Date();
  for(const time of $('entries').querySelectorAll('time[data-created]')){
    const text=timeLabel(Number(time.dataset.created),now);
    if(time.textContent!==text)time.textContent=text;
  }
  const nextDay=new Date(now.getFullYear(),now.getMonth(),now.getDate()+1);
  midnightTimer=setTimeout(updateDayLabels,nextDay-now);
}
function releaseHiddenThumbs(visible) {
  const ids=new Set(visible.map(entry=>entry.id));
  for(const [id,thumb] of photoThumbs){
    if(ids.has(id))continue;
    if(thumb.url)URL.revokeObjectURL(thumb.url);
    photoThumbs.delete(id);
  }
}

function photoThumb(entry) {
  if(photoThumbs.has(entry.id))return photoThumbs.get(entry.id).element;
  const element=document.createElement('div');
  element.className='entry-thumb';
  element.append(svgFor('image'));
  const thumb={element,url:null};
  photoThumbs.set(entry.id,thumb);
  const showImage=(blob,onError)=>{
    if(!blob?.size||photoThumbs.get(entry.id)!==thumb)return;
    const img=document.createElement('img');
    thumb.url=URL.createObjectURL(blob);
    img.alt='';
    img.loading='lazy';
    img.className='pending-photo';
    img.onload=()=>{
      img.classList.remove('pending-photo');
      element.replaceChildren(img);
    };
    img.onerror=()=>{
      if(photoThumbs.get(entry.id)!==thumb)return;
      img.remove();
      URL.revokeObjectURL(thumb.url);
      thumb.url=null;
      onError?.();
    };
    img.src=thumb.url;
    element.append(img);
  };
  const fromOriginal=async ()=>{
    try{
      const blob=await readBlob(entry.id);
      if(!blob||photoThumbs.get(entry.id)!==thumb)return;
      showImage(photoSource(entry,blob));
    }catch(error){console.info('Не удалось прочитать миниатюру:',error?.name);}
  };
  if(entry.thumbnail?.size)showImage(entry.thumbnail,fromOriginal);
  else fromOriginal();
  return element;
}
function releaseViewer() {if(viewerUrl){URL.revokeObjectURL(viewerUrl);viewerUrl=null;}}
function closeDialog(id) {const dialog=$(id);if(dialog.open) dialog.close();}
function showDialog(id) {const dialog=$(id);if(!dialog.open)dialog.showModal();}

async function refresh() {
  const serial=++refreshSerial;
  let records=await readAll();
  const expired=Date.now()-TRASH_RETENTION_MS;
  const due=records.filter(entry=>entry.deletedAt&&entry.deletedAt<=expired);
  if(due.length){
    await purgeTrash(due);
    records=await readAll();
  }
  if(serial!==refreshSerial)return;
  state.entries=records.filter(entry=>!entry.deletedAt).sort((a,b)=>{
    if(a.pinOrder||b.pinOrder)return (a.pinOrder||Infinity)-(b.pinOrder||Infinity);
    return b.created-a.created||String(b.id).localeCompare(String(a.id));
  });
  state.trash=records.filter(entry=>entry.deletedAt).sort((a,b)=>b.deletedAt-a.deletedAt);
  if(viewedTrashId&&!state.trash.some(entry=>entry.id===viewedTrashId))closeDialog('viewer');
  clearTimeout(trashTimer);
  const oldest=state.trash.at(-1);
  if(oldest)trashTimer=setTimeout(checkTrash,Math.max(0,oldest.deletedAt+TRASH_RETENTION_MS-Date.now()));
  render();
}
function checkTrash(){
  if(!state.db)return;
  if(state.mode==='trash'&&state.trash.some(entry=>entry.deletedAt<=Date.now()-TRASH_RETENTION_MS))render();
  refresh().catch(error=>console.info('Не удалось проверить недавно удалённые записи:',error?.name));
}
function render() {
  clearTimeout(searchTimeout);
  openSwipeRow=null;
  const term=$('searchInput').value.trim().toLocaleLowerCase('ru-RU');
  const mode=state.mode;
  const inTrash=mode==='trash';
  const inCategory=Boolean(CATEGORY_TITLES[mode]);
  const customCategory=state.categories.find(category=>category.id===mode);
  const deleted=inTrash?state.trash.filter(entry=>entry.deletedAt>Date.now()-TRASH_RETENTION_MS):[];
  let list=inTrash?deleted:state.entries;
  if(inCategory||customCategory)list=list.filter(record=>belongsToCategory(record,mode));
  if(term)list=list.filter(record=>[recordName(record),record.originalName,recordText(record)].some(value=>String(value||'').toLocaleLowerCase('ru-RU').includes(term)));
  const limit=mode==='home'&&!term&&!state.selecting?RECENT_LIMIT:Infinity;
  const visible=list.slice(0,limit);
  releaseHiddenThumbs(visible);
  $('listTitle').textContent=inTrash?t('Недавно удалённые'):mode==='home'?t(term?'Результаты поиска':'Последние добавления'):mode==='all'?t('Все добавления'):categoryTitle(mode);
  $('searchInput').placeholder=t(({link:'Поиск по ссылкам',image:'Поиск по фото',video:'Поиск по видео',favorites:'Поиск по избранному',trash:'Поиск по удалённым',home:'Поиск по помойке',all:'Поиск по помойке'})[mode] || 'Поиск по записям');
  $('searchInput').setAttribute('aria-label',$('searchInput').placeholder);
  $('backButton').classList.toggle('hidden',mode==='home');
  $('trashTools').classList.toggle('hidden',!inTrash);
  $('emptyTrashButton').disabled=!deleted.length;
  $('restoreAllButton').disabled=!deleted.length;
  $('selectionToggle').classList.toggle('hidden',inTrash);
  $('quickTextForm').closest('.bottom-actions').classList.toggle('hidden',inTrash);
  $('moreButton').classList.toggle('hidden',state.selecting||!(mode==='home'&&!term&&list.length>RECENT_LIMIT));
  $('moreButton').textContent=t('Ещё ({count})',{count:list.length-RECENT_LIMIT});
  updateSelectionUI();
  document.querySelectorAll('.categories [data-category]').forEach(button=>{
    button.classList.toggle('active',button.dataset.category===mode);
    if(button.dataset.category===mode)button.setAttribute('aria-current','true');
    else button.removeAttribute('aria-current');
  });

  const container=$('entries');container.replaceChildren();
  if(!visible.length){const p=document.createElement('p');p.className='empty';if(term||inCategory||customCategory||inTrash){p.textContent=t(term?'Ничего не найдено.':'Здесь пока пусто.');}else{p.append(document.createTextNode(t('Помойка пустая.')),document.createElement('br'),document.createTextNode(t('Добавьте что-нибудь.')));}container.append(p);return;}
  for(const entry of visible){
    const row=document.createElement('article');row.className='entry';row.dataset.entryId=String(entry.id);
    row.classList.toggle('selection-mode',state.selecting);
    row.classList.toggle('is-selected',selectedIds.has(entry.id));
    const slide=document.createElement('div');slide.className='entry-slide';
    const main=document.createElement('button');main.type='button';main.className='entry-main';main.setAttribute('aria-label',t('Открыть: {name}',{name:recordName(entry)}));if(state.selecting)main.setAttribute('aria-pressed',String(selectedIds.has(entry.id)));
    main.addEventListener('click',()=>{
      if(state.selecting){toggleSelected(entry.id);return;}
      if(row.classList.contains('swipe-open')){setSwipeRow(row);return;}
      openViewer(entry.id);
    });
    if(!state.selecting&&!inTrash)main.setAttribute('aria-keyshortcuts','ArrowRight ArrowLeft');
    const thumb=entry.type==='image'?photoThumb(entry):document.createElement('div');
    if(entry.type!=='image'){
      thumb.className='entry-thumb';
      thumb.append(svgFor(entry.type));
    }
    const info=document.createElement('div');info.className='entry-info';
    const name=document.createElement('div');name.className='entry-name';name.textContent=recordName(entry);
    const meta=document.createElement('div');meta.className='entry-meta';
    const date=document.createElement('time');
    const timestamp=entry.deletedAt||entry.created;
    date.dataset.created=timestamp;
    date.textContent=timeLabel(timestamp);
    meta.append(t(LABELS[entry.type]||'Файл')+' · ',date);
    if(entry.pinOrder){
      const pin=document.createElement('span');
      pin.className='entry-pin';
      pin.title=t('Закреплено');
      pin.textContent=t('Закреплено');
      meta.prepend(pin);
    }
    info.append(name,meta);
    if(state.selecting){const marker=document.createElement('span');marker.className='selection-mark';marker.setAttribute('aria-hidden','true');main.append(marker);}
    main.append(thumb,info);
    slide.append(main);
    if(inTrash){
      const restore=document.createElement('button');
      restore.type='button';
      restore.className='restore-entry';
      restore.textContent=t('Восстановить');
      restore.setAttribute('aria-label',t('Восстановить: {name}',{name:recordName(entry)}));
      restore.addEventListener('click',()=>restoreEntry(entry.id,restore));
      slide.append(restore);
      row.append(slide);
      container.append(row);
      continue;
    }
    const swipeDelete=document.createElement('button');swipeDelete.type='button';swipeDelete.className='swipe-delete';
    swipeDelete.setAttribute('aria-label',t('Удалить: {name}',{name:recordName(entry)}));swipeDelete.title=t('Удалить запись');
    swipeDelete.innerHTML='<img src="./trash-swipe.png" alt="" aria-hidden="true">';
    swipeDelete.addEventListener('click',()=>deleteSwipedEntry(entry.id,row));
    const swipeFavorite=document.createElement('button');swipeFavorite.type='button';swipeFavorite.className='swipe-favorite';
    const favoriteAction=t(entry.favorite?'Убрать из избранного':'В избранное');
    swipeFavorite.title=favoriteAction;
    swipeFavorite.setAttribute('aria-label',favoriteAction+': '+recordName(entry));
    swipeFavorite.setAttribute('aria-pressed',String(Boolean(entry.favorite)));
    swipeFavorite.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2.8 2.8 5.9 6.5.8-4.8 4.5 1.3 6.4-5.8-3.2-5.8 3.2 1.3-6.4-4.8-4.5 6.5-.8Z"/></svg>';
    swipeFavorite.addEventListener('click',()=>setFavoriteFromSwipe(entry,row));
    for(const action of [swipeDelete,swipeFavorite]){
      action.tabIndex=-1;
      action.setAttribute('aria-hidden','true');
    }
    const options=document.createElement('button');options.type='button';options.className='entry-options';options.textContent='⋯';options.setAttribute('aria-label',t('Действия с записью: {name}',{name:recordName(entry)}));options.addEventListener('click',()=>openItemMenu(entry.id));
    if(canCopyRecord(entry)){
      const copy=document.createElement('button');copy.type='button';copy.className='entry-copy';copy.title=t('Копировать');
      copy.setAttribute('aria-label',t('Копировать содержимое: {name}',{name:recordName(entry)}));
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
      setCategoryMembership(current,'favorites',favorite);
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
  if(categoryTitle(state.mode)){
    setSwipeRow(row);
    return deleteFromCategory([id],state.mode);
  }
  row.dataset.deleting='1';
  const slide=row.querySelector('.entry-slide');
  slide.style.transition='transform .18s ease-out';
  slide.style.transform=`translate3d(-${row.getBoundingClientRect().width}px,0,0)`;
  try{
    await moveRecordsToTrash([id]);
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
function imageThumbnail(blob,{maxSide=400,format='image/jpeg'}={}) {
  return new Promise(resolve=>{
    const url=URL.createObjectURL(blob),image=new Image();
    image.onload=()=>{
      try {
        const w=image.naturalWidth,h=image.naturalHeight;
        if(!w||!h){URL.revokeObjectURL(url);resolve(null);return;}
        const scale=Math.min(1,maxSide/Math.max(w,h));
        const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(w*scale));canvas.height=Math.max(1,Math.round(h*scale));
        canvas.getContext('2d',{alpha:format==='image/png'}).drawImage(image,0,0,canvas.width,canvas.height);
        canvas.toBlob(result=>{URL.revokeObjectURL(url);resolve(result)},format,.78);
      }catch{URL.revokeObjectURL(url);resolve(null);}
    };
    image.onerror=()=>{URL.revokeObjectURL(url);resolve(null);};
    image.src=url;
  });
}
async function storeFile(file,created=Date.now()) {
  const type=classifyFile(file);
  const entry={id:newId(),created,type,title:'',text:'',originalName:file.name||t('Без названия'),mime:file.type||'',size:file.size,thumbnail:null};
  if(type==='image'&&file.size)entry.thumbnail=await imageThumbnail(photoSource(entry,file));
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
  if(saved<files.length)showToast(t('Сохранено файлов: {count} из {total}',{count:saved,total:files.length}));
  else showToast(saved===1?'Файл сохранён':t('Сохранено файлов: {count}',{count:saved}));
}

// Передача файлов наружу происходит ТОЛЬКО по нажатию пользователя через меню iOS.
function inferFileMime(record) {
  if (record.mime && record.mime !== 'application/octet-stream') return record.mime;
  const extension=(record.originalName||'').split('.').pop().toLowerCase();
  return ({mp3:'audio/mpeg',m4a:'audio/mp4',aac:'audio/aac',wav:'audio/wav',flac:'audio/flac',ogg:'audio/ogg',
    mp4:'video/mp4',mov:'video/quicktime',m4v:'video/x-m4v',jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',
    heic:'image/heic',heif:'image/heif',webp:'image/webp',gif:'image/gif',bmp:'image/bmp',avif:'image/avif',
    tif:'image/tiff',tiff:'image/tiff',svg:'image/svg+xml',pdf:'application/pdf'})[extension] || 'application/octet-stream';
}
function photoSource(record,blob) {
  if(blob.type.startsWith('image/'))return blob;
  const mime=inferFileMime(record);
  return mime.startsWith('image/')?blob.slice(0,blob.size,mime):blob;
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
  if(record.type==='image'&&blob instanceof File)return {files:[blob]};
  const filename=record.originalName||t('Сохранённый файл');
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
  const pin=$('menuPin');
  pin.classList.toggle('is-unpin',Boolean(entry.pinOrder));
  localizeText(pin.querySelector('span'),entry.pinOrder?'Открепить':'Закрепить');
  const sizeLabel=$('itemMenuSize');
  const hasAttachment=Boolean(entry.originalName)||Number(entry.size)>0;
  sizeLabel.textContent=hasAttachment?formatBytes(Number(entry.size)):'';
  sizeLabel.classList.toggle('hidden',!hasAttachment);
  $('menuCopy').classList.toggle('hidden',!canCopyRecord(entry));
  $('menuMoveCategory').classList.toggle('hidden',!orderedCategoryIds().some(id=>belongsToCategory(entry,id)));
  const serial=++menuShareSerial;
  const button=$('menuShare');
  if(entry.type==='link'||(entry.type==='text'&&recordText(entry))){
    menuSharePayload=shareablePayload(entry,null);
    button.disabled=false;
    localizeText(button.querySelector('span'),'Поделиться');
  }else{
    menuSharePayload=null;
    button.disabled=true;
    localizeText(button.querySelector('span'),'Поделиться (подготовка…)');
    readBlob(id).then(blob=>{
      if(serial!==menuShareSerial || state.currentId!==id)return;
      menuSharePayload=shareablePayload(entry,blob);
      button.disabled=!menuSharePayload;
      localizeText(button.querySelector('span'),'Поделиться');
      if(!menuSharePayload)showToast('Файл не найден в локальном хранилище.');
    }).catch(()=>{
      if(serial!==menuShareSerial)return;
      button.disabled=true;
      localizeText(button.querySelector('span'),'Поделиться недоступно');
    });
  }
  showDialog('itemMenu');
}

function bindCategoryAssignment(){
  const source=$('assignSource'),target=$('assignTarget'),save=$('assignCategorySave');
  const availableCategories=()=>orderedCategoryIds().map(id=>({id,title:categoryTitle(id)}));
  let action=null;
  const options=categories=>categories.map(category=>new Option(category.title,category.id));
  const showDestinations=()=>{
    const destinations=availableCategories().filter(category=>action.move?
      category.id!==source.value:!belongsToCategory(action.entry,category.id));
    target.replaceChildren(new Option(t('Выберите категорию'),''),...options(destinations));
    $('assignTargetField').classList.toggle('hidden',!destinations.length);
    const empty=$('assignCategoryEmpty');
    empty.classList.toggle('hidden',Boolean(destinations.length));
    empty.textContent=t('Нет других категорий');
    save.disabled=true;
    save.classList.toggle('hidden',!destinations.length);
  };
  const open=(move)=>{
    const entry=state.entries.find(record=>record.id===state.currentId);
    if(!entry)return;
    action={entry,move};
    source.disabled=false;
    target.disabled=false;
    $('assignCategoryTitle').textContent=t(move?'Перенести в категорию':'Добавить в категорию');
    save.textContent=t(move?'Перенести':'Добавить');
    $('assignSourceField').classList.toggle('hidden',!move);
    const memberships=availableCategories().filter(category=>belongsToCategory(entry,category.id));
    source.replaceChildren(...options(memberships));
    if(memberships.some(category=>category.id===state.mode))source.value=state.mode;
    showDestinations();
    closeDialog('itemMenu');
    showDialog('assignCategory');
  };
  $('menuMoveCategory').addEventListener('click',()=>open(true));
  $('menuAddCategory').addEventListener('click',()=>open(false));
  source.addEventListener('change',showDestinations);
  target.addEventListener('change',()=>{save.disabled=!target.value;});
  $('assignCategoryForm').addEventListener('submit',async event=>{
    event.preventDefault();
    const destination=target.value;
    if(!action||!destination||save.disabled)return;
    const {entry,move}=action;
    const origin=move?source.value:null;
    const submitted=action;
    save.disabled=true;
    source.disabled=true;
    target.disabled=true;
    let updated=false;
    try{
      await updateRecord(entry.id,(current,store)=>{
        if(move){
          if(!belongsToCategory(current,origin))return;
          setCategoryMembership(current,origin,false);
        }
        setCategoryMembership(current,destination,true);
        store.put(current);
        updated=true;
      });
      if(action===submitted)closeDialog('assignCategory');
      await refresh();
      showToast(updated?(move?'Запись перенесена':'Запись добавлена в категорию'):'Запись или её категория уже изменилась');
    }catch(error){
      if(action===submitted){
        save.disabled=false;
        source.disabled=false;
        target.disabled=false;
      }
      showToast('Не удалось изменить категорию записи');
    }
  });
}
function startRename(id){
  const entry=state.entries.find(r=>r.id===id);if(!entry)return;
  state.renameId=id;
  $('renameInput').value=recordName(entry);
  showDialog('renameDialog');
}
function viewerButton(text,onClick){const button=document.createElement('button');button.type='button';button.textContent=text;button.addEventListener('click',onClick);return button;}
async function openViewer(id) {
  const record=(state.mode==='trash'?state.trash:state.entries).find(r=>r.id===id);
  if(!record||record.deletedAt&&record.deletedAt<=Date.now()-TRASH_RETENTION_MS)return;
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
      const displayBlob=record.type==='image'?photoSource(record,file):
        (recordIsAudio(record)&&!file.type)?new Blob([file],{type:mime}):file;
      viewerUrl=URL.createObjectURL(displayBlob);
      if(record.type==='image'){
        const img=document.createElement('img');
        img.alt=recordName(record);
        img.addEventListener('error',()=>{
          const message=document.createElement('p');
          message.className='file-description';
          message.textContent=t('Не удалось показать фото');
          img.replaceWith(message);
        });
        img.src=viewerUrl;
        body.append(img);
      }else if(record.type==='video'){
        const video=document.createElement('video');video.src=viewerUrl;video.controls=true;video.playsInline=true;video.preload='metadata';body.append(video);
      }else if(recordIsAudio(record)){
        const audio=document.createElement('audio');audio.src=viewerUrl;audio.controls=true;audio.preload='metadata';audio.setAttribute('aria-label',t('Аудиоплеер: {name}',{name:recordName(record)}));body.append(audio);
      }else if(record.type==='text'&&file.size<2*1024*1024){
        const content=document.createElement('div');content.className='text-preview';content.textContent=await file.text();body.append(content);
      }else{
        const description=document.createElement('div');description.className='file-description';description.textContent=record.originalName||t('Файл');body.append(description);
      }
      sharePayload=shareablePayload(record,file);
    }catch(error){console.error(error);showToast('Не удалось прочитать файл.');return;}
  }
  if(record.deletedAt){
    if(record.deletedAt<=Date.now()-TRASH_RETENTION_MS){releaseViewer();return;}
    viewedTrashId=id;
    const restore=viewerButton(t('Восстановить'),()=>restoreEntry(id,restore));
    buttons.append(restore);
    showDialog('viewer');
    return;
  }
  // Остальные действия доступны в меню «⋯».
  buttons.append(viewerButton(t('Переименовать'),()=>{closeDialog('viewer');startRename(id)}));
  buttons.append(viewerButton(t('Поделиться'),()=>shareFromTap(sharePayload)));
  if(canCopyRecord(record)){
    const copy=viewerButton('',()=>copyRecordFromTap(record));
    copy.classList.add('viewer-copy');copy.setAttribute('aria-label',t('Копировать содержимое'));copy.title=t('Копировать');
    copy.innerHTML='<img src="./copy-icon.png" alt="" aria-hidden="true">';
    buttons.append(copy);
  }
  showDialog('viewer');
}
function formatBytes(n){
  if(n<1024)return `${n} ${t('Б')}`;
  if(n<1048576)return `${(n/1024).toFixed(n<10240?1:0)} ${t('КБ')}`;
  if(n<1073741824)return `${(n/1048576).toFixed(1)} ${t('МБ')}`;
  return `${(n/1073741824).toFixed(2)} ${t('ГБ')}`;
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
    return convertToClipboardPNG(photoSource(record,blob));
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

function canClearRecent(){
  return state.mode==='home'&&state.selecting&&!$('searchInput').value.trim();
}

function updateSelectionUI(){
  const selecting=state.selecting;
  $('selectionToggle').textContent=t(selecting?'Отмена':'Выбор');
  $('selectionToggle').setAttribute('aria-pressed',String(selecting));
  $('selectionBar').classList.toggle('hidden',!selecting);
  $('selectionBar').closest('.bottom-actions').classList.toggle('selecting',selecting);
  $('selectionCount').textContent=t('Выбрано: {count}',{count:selectedIds.size});
  $('selectionDelete').disabled=selectedIds.size===0;
  // Не меняем состояние/надпись этой кнопки при каждом изменении выбора:
  // отключение и замена "Поделиться" на "Подготовка…" вызывали мигание в iOS.
  $('selectionShare').disabled=selectedIds.size===0;
  const recent=canClearRecent();
  const category=Boolean(categoryTitle(state.mode))&&state.mode!=='favorites';
  const clear=$('clearCategoryButton');
  clear.classList.toggle('hidden',!recent&&!category);
  clear.disabled=recent?state.entries.length===0:selecting;
  clear.title=t(recent?'Удалить последние добавления':'Очистить категорию');
  clear.setAttribute('aria-label',recent?clear.title:t('Удалить все записи этой категории'));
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
      files.push(record.type==='image'?shareablePayload(record,blob).files[0]:
        new File([blob],record.originalName||t('Файл'),{type:inferFileMime(record)}));
    }
  }
  if(!files.length)return {text:textParts.join('\n\n')};
  if(textParts.length){
    files.push(new File([textParts.join('\n\n')],t('Текст и ссылки.txt'),{type:'text/plain'}));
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
async function deleteFromCategory(ids,category,exitSelection=false){
  const dialog=$('categoryDeleteDialog');
  if(dialog.open)return;
  dialog.returnValue='';
  $('categoryDeleteTitle').textContent=t(ids.length===1?'Откуда вы хотите удалить файл?':'Откуда вы хотите удалить файлы?');
  const closed=new Promise(resolve=>{
    dialog.addEventListener('close',()=>resolve(dialog.returnValue),{once:true});
  });
  showDialog('categoryDeleteDialog');
  const action=await closed;
  if(!action)return;
  try{
    if(action==='remove'){
      await updateRecords(ids,(entry,store)=>{
        if(entry.deletedAt||!belongsToCategory(entry,category))return;
        setCategoryMembership(entry,category,false);
        store.put(entry);
      });
    }else{
      await moveRecordsToTrash(ids,category);
    }
    if(exitSelection&&state.mode===category){
      state.selecting=false;selectedIds.clear();bulkShareSerial++;bulkSharePayload=null;
    }
    await refresh();
    showToast(action==='remove'?'Убрано из категории':ids.length===1?'Запись удалена':'Записи удалены');
  }catch{showToast(action==='remove'?'Не удалось убрать из категории':'Ошибка удаления');}
}

async function deleteSelected(){
  if(!state.selecting||!selectedIds.size)return;
  const ids=[...selectedIds];
  if(categoryTitle(state.mode))return deleteFromCategory(ids,state.mode,true);
  const originNotice=state.entries.some(entry=>selectedIds.has(entry.id)&&
    (entry.favorite||entry.categoryIds?.length||entry.hideTypeCategory))?
    '\n'+t('Они также исчезнут из других категорий.'):'';
  if(!confirm(t('Удалить выбранные записи ({count})?',{count:ids.length})+originNotice+'\n'+t('Их можно восстановить в течение 3 дней.')))return;
  try{
    await moveRecordsToTrash(ids);
    state.selecting=false;selectedIds.clear();bulkShareSerial++;bulkSharePayload=null;
    await refresh();
    showToast('Выбранные записи удалены');
  }catch(error){showToast('Не удалось удалить выбранные записи');}
}

async function deleteOne(id){
  const record=state.entries.find(r=>r.id===id);if(!record)return;
  if(categoryTitle(state.mode))return deleteFromCategory([id],state.mode);
  const originNotice=hasOtherCategories(record,state.mode)&&(record.categoryIds?.length||record.favorite||record.hideTypeCategory)?
    '\n'+t('Запись также исчезнет из других категорий.'):'';
  if(!confirm(t('Удалить «{name}»?',{name:recordName(record)})+originNotice))return;
  try{await moveRecordsToTrash([id]);await refresh();showToast('Запись удалена');}catch{showToast('Ошибка удаления');}
}
function deleteCategory(){
  const category=state.mode;
  if(!categoryTitle(category)||category==='favorites'||state.selecting)return;
  const ids=state.entries.filter(record=>belongsToCategory(record,category)).map(record=>record.id);
  if(!ids.length){showToast('Категория пуста');return;}
  return deleteFromCategory(ids,category);
}
async function deleteRecent(){
  if(!canClearRecent())return;
  const records=state.entries.slice(0,RECENT_LIMIT);
  if(!records.length)return;
  if(!confirm(t('Удалить все записи из подборки «Последние добавления»?')+'\n'+t('Их можно восстановить в течение 3 дней.')))return;
  try{
    await moveRecordsToTrash(records.map(record=>record.id));
    state.selecting=false;selectedIds.clear();bulkShareSerial++;bulkSharePayload=null;
    await refresh();
    showToast('Последние добавления удалены');
  }catch(error){showToast('Не удалось удалить последние добавления');}
}
async function deleteEverything(){
  const button=$('appDeleteAll');
  if(button.disabled)return;
  closeDialog('appMenu');
  if(!confirm(t('Безвозвратно удалить все записи и файлы из всех категорий и пространств, включая «Недавно удалённые»?')+'\n'+t('Восстановить их будет невозможно.')))return;
  button.disabled=true;
  try{
    await txRun([ENTRY_STORE,BLOB_STORE],'readwrite',tx=>{
      tx.objectStore(ENTRY_STORE).clear();
      tx.objectStore(BLOB_STORE).clear();
    });
    refreshSerial++;
    clearTimeout(trashTimer);
    state.entries=[];
    state.trash=[];
    menuShareSerial++;
    menuSharePayload=null;
    closeDialog('viewer');
    setMode('home');
    showToast('Помойка очищена');
  }catch(error){showToast('Ошибка удаления');}
  finally{button.disabled=false;}
}

async function restoreRecords(ids){
  let restored=false;
  await updateRecords(ids,(entry,store)=>{
    if(!entry.deletedAt||entry.deletedAt<=Date.now()-TRASH_RETENTION_MS)return;
    delete entry.deletedAt;
    store.put(entry);
    restored=true;
  });
  await refresh();
  return restored;
}

async function restoreEntry(id,button){
  if(button.disabled)return;
  button.disabled=true;
  try{
    const restored=await restoreRecords([id]);
    showToast(restored?'Запись восстановлена':'Запись уже недоступна');
  }catch(error){
    showToast('Не удалось восстановить запись');
  }finally{button.disabled=false;}
}

async function restoreAll(){
  const button=$('restoreAllButton');
  if(state.mode!=='trash'||button.disabled)return;
  if(!confirm(t('Восстановить все записи из «Недавно удалённых»?')+'\n'+t('Записи вернутся в прежние категории.')))return;
  button.disabled=true;
  try{
    const restored=await restoreRecords(state.trash.map(entry=>entry.id));
    showToast(restored?'Записи восстановлены':'Нет записей для восстановления');
  }catch{
    button.disabled=false;
    showToast('Не удалось восстановить записи');
  }
}

async function emptyTrash(){
  const records=state.trash;
  if(state.mode!=='trash'||!records.length)return;
  if(!confirm(t('Навсегда удалить все записи из «Недавно удалённых»?')+'\n'+t('Действие отменить нельзя.')))return;
  const button=$('emptyTrashButton');
  button.disabled=true;
  try{
    await purgeTrash(records);
    await refresh();
    showToast('Недавно удалённые очищены');
  }catch(error){
    button.disabled=false;
    showToast('Не удалось очистить недавно удалённые');
  }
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
  return new File([blob],`${t('Из буфера')}${index?'-'+(index+1):''}.${ext}`,{type});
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
      if(saved<total)showToast(t('Сохранено из буфера: {count} из {total}',{count:saved,total}));
      else if(saved>1)showToast(t('Сохранено из буфера: {count}',{count:saved}));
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
async function categoryIconData(file){
  if(file.size>12*1024*1024)throw new Error(t('Выберите изображение до 12 МБ'));
  const blob=await imageThumbnail(file,{maxSide:128,format:'image/png'});
  if(!blob)throw new Error(t('Не удалось открыть изображение'));
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(reader.result);
    reader.onerror=()=>reject(new Error(t('Не удалось прочитать изображение')));
    reader.readAsDataURL(blob);
  });
}

function addCategoryTile(category){
  const button=document.createElement('button');
  button.type='button';
  button.className='category';
  button.dataset.category=category.id;
  const label=document.createElement('span');
  label.textContent=category.title;
  const icon=category.image?.startsWith('data:image/png;base64,')?document.createElement('img'):svgFor(category.icon);
  if(icon instanceof HTMLImageElement){
    icon.src=category.image;
    icon.alt='';
    icon.className='category-custom-image';
  }
  button.append(icon,label);
  $('addCategoryButton').before(button);
  wrapCategoryTile(button, true);
}

function wrapCategoryTile(tile, removable=false){
  const id=tile.dataset.category;
  const cell=document.createElement('div');
  cell.className='category-cell';
  cell.dataset.tile=id;
  tile.before(cell);
  cell.append(tile);
  if(removable){
    const remove=document.createElement('button');
    remove.type='button';
    remove.className='category-remove';
    remove.setAttribute('aria-label',t('Удалить категорию: {name}',{name:categoryTitle(id)}));
    remove.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>';
    cell.append(remove);
  }
  categoryTiles.set(id,cell);
}

function renderCategoryOrder(){
  const ids=orderedCategoryIds();
  const extras=$('extraCategories');
  const trash=extras.querySelector('[data-category="trash"]');
  for(const [id,cell] of categoryTiles)if(!ids.includes(id))cell.remove();
  ids.forEach((id,index)=>{
    const cell=categoryTiles.get(id);
    if(index<4)extras.before(cell);
    else trash.before(cell);
  });
}

async function swapCategories(from,to){
  const order=orderedCategoryIds();
  const first=order.indexOf(from),last=order.indexOf(to);
  if(first<0||last<0||first===last)return;
  [order[first],order[last]]=[order[last],order[first]];
  const layout={...categoryLayout,order};
  await txRun([CATEGORY_STORE],'readwrite',tx=>tx.objectStore(CATEGORY_STORE).put(layout));
  categoryLayout=layout;
  renderCategoryOrder();
}

async function removeCategory(id){
  const category=state.categories.find(item=>item.id===id);
  if(!category)return;
  if(!confirm(t('Удалить категорию «{name}»?',{name:category.title})+'\n'+t('Файлы и записи сохранятся.')))return;
  const layout={...categoryLayout,order:categoryLayout.order.filter(item=>item!==id)};
  try{
    await txRun([CATEGORY_STORE,ENTRY_STORE],'readwrite',tx=>{
      const categories=tx.objectStore(CATEGORY_STORE);
      categories.put(layout);
      categories.delete(id);
      const request=tx.objectStore(ENTRY_STORE).openCursor();
      request.onsuccess=()=>{
        const cursor=request.result;
        if(!cursor)return;
        const entry=cursor.value;
        if(belongsToCategory(entry,id)){
          setCategoryMembership(entry,id,false);
          cursor.update(entry);
        }
        cursor.continue();
      };
    });
    categoryLayout=layout;
    state.categories=state.categories.filter(category=>category.id!==id);
    renderCategoryOrder();
    categoryTiles.delete(id);
    if(state.mode===id)setMode('home');
    await refresh();
    $('editCategoriesButton').focus({preventScroll:true});
    showToast('Категория удалена');
  }catch(error){showToast('Не удалось удалить категорию');}
}

function bindCategoryEditing(nav){
  const edit=$('editCategoriesButton');
  let drag=null;
  let busy=false;
  const editing=()=>nav.classList.contains('editing-categories');
  const move=async (from,to)=>{
    if(busy||!to||from===to)return;
    busy=true;
    try{
      await swapCategories(from,to);
      if(editing())categoryTiles.get(from)?.querySelector('.category').focus({preventScroll:true});
    }catch(error){showToast('Не удалось изменить порядок категорий');}
    finally{busy=false;}
  };
  const finishDrag=()=>{
    if(!drag)return;
    cancelAnimationFrame(drag.frame);
    drag.cell.classList.remove('drag-source');
    drag.over?.classList.remove('drag-target');
    drag.preview?.remove();
    drag=null;
  };
  function setEditing(active){
    if(!active)finishDrag();
    nav.classList.toggle('editing-categories',active);
    localizeText(edit,active?'Готово':'Изменить');
    edit.setAttribute('aria-pressed',String(active));
    $('addCategoryButton').disabled=active;
    for(const cell of categoryTiles.values()){
      const tile=cell.querySelector('.category');
      if(active)tile.setAttribute('aria-keyshortcuts','ArrowLeft ArrowRight ArrowUp ArrowDown');
      else tile.removeAttribute('aria-keyshortcuts');
    }
  }
  for(const tile of nav.querySelectorAll('[data-category]:not([data-category="trash"])'))wrapCategoryTile(tile);
  edit.addEventListener('click',()=>setEditing(!editing()));
  nav.addEventListener('click',async event=>{
    const remove=event.target.closest('.category-remove');
    if(!remove||!editing()||busy)return;
    busy=true;
    try{await removeCategory(remove.closest('.category-cell').dataset.tile);}
    finally{busy=false;}
  });
  nav.addEventListener('keydown',event=>{
    if(!editing())return;
    if(event.key==='Escape'){setEditing(false);edit.focus();return;}
    const id=event.target.closest('.category-cell')?.dataset.tile;
    const offset={ArrowLeft:-1,ArrowRight:1,ArrowUp:-4,ArrowDown:4}[event.key];
    if(!id||!offset||!event.target.matches('.category'))return;
    event.preventDefault();
    const ids=orderedCategoryIds();
    move(id,ids[ids.indexOf(id)+offset]);
  });
  nav.addEventListener('contextmenu',event=>{
    if(editing()&&event.target.closest('.category-cell'))event.preventDefault();
  });
  nav.addEventListener('pointerdown',event=>{
    const cell=event.target.closest('.category')?.closest('.category-cell');
    if(!editing()||busy||drag||!cell||event.button!==0)return;
    const rect=cell.getBoundingClientRect();
    drag={cell,id:event.pointerId,x:event.clientX,y:event.clientY,rect};
    nav.setPointerCapture(event.pointerId);
  });
  const updateDragTarget=()=>{
    const over=document.elementFromPoint(drag.clientX,drag.clientY)?.closest('.category-cell');
    if(over===drag.over)return;
    drag.over?.classList.remove('drag-target');
    drag.over=over;
    if(over!==drag.cell)over?.classList.add('drag-target');
  };
  const scrollDuringDrag=()=>{
    if(!drag?.preview)return;
    const edge=44;
    const step=drag.clientY<edge?-8:drag.clientY>window.innerHeight-edge?8:0;
    if(step){window.scrollBy(0,step);updateDragTarget();}
    drag.frame=requestAnimationFrame(scrollDuringDrag);
  };
  nav.addEventListener('pointermove',event=>{
    if(!drag||drag.id!==event.pointerId)return;
    drag.clientX=event.clientX;
    drag.clientY=event.clientY;
    const dx=event.clientX-drag.x,dy=event.clientY-drag.y;
    if(!drag.preview){
      if(Math.hypot(dx,dy)<7)return;
      const preview=drag.cell.querySelector('.category').cloneNode(true);
      preview.removeAttribute('data-category');
      preview.classList.add('category-drag-preview');
      preview.setAttribute('aria-hidden','true');
      preview.tabIndex=-1;
      Object.assign(preview.style,{left:drag.rect.left+'px',top:drag.rect.top+'px',
        width:drag.rect.width+'px',height:drag.rect.height+'px'});
      document.body.append(preview);
      drag.preview=preview;
      drag.cell.classList.add('drag-source');
      drag.frame=requestAnimationFrame(scrollDuringDrag);
    }
    drag.preview.style.transform=`translate3d(${dx}px,${dy}px,0)`;
    updateDragTarget();
  });
  nav.addEventListener('pointerup',event=>{
    if(!drag||drag.id!==event.pointerId)return;
    const from=drag.cell.dataset.tile,to=drag.over?.dataset.tile;
    finishDrag();
    move(from,to);
  });
  nav.addEventListener('lostpointercapture',finishDrag);
  nav.addEventListener('pointercancel',finishDrag);
  return setEditing;
}

function bindCategories(){
  const toggle=$('categoryMenuButton');
  const extras=$('extraCategories');
  const nav=toggle.closest('.categories');
  const setEditing=bindCategoryEditing(nav);
  toggle.addEventListener('click',()=>{
    const expanded=extras.classList.contains('hidden');
    extras.classList.toggle('hidden',!expanded);
    toggle.setAttribute('aria-expanded',String(expanded));
    localizeText(toggle.querySelector('span'),expanded?'Скрыть категории':'Ещё категории');
    $('editCategoriesButton').classList.toggle('hidden',!expanded);
    if(!expanded)setEditing(false);
  });
  nav.addEventListener('click',event=>{
    if(nav.classList.contains('editing-categories'))return;
    const tile=event.target.closest('button[data-category]');
    if(tile)setMode(state.mode===tile.dataset.category?'home':tile.dataset.category);
  });
  const form=$('createCategoryForm');
  const name=$('categoryName');
  const save=$('saveCategory');
  const chooseIcon=$('chooseCategoryIcon');
  const iconInput=$('categoryIconFile');
  const iconPreview=$('customIconPreview');
  const iconStatus=$('categoryIconStatus');
  let customIcon='';
  let formSession=0;
  for(const [icon,title] of Object.entries(CATEGORY_ICONS)){
    const label=document.createElement('label');
    const input=document.createElement('input');
    input.type='radio';
    input.name='icon';
    input.value=icon;
    input.defaultChecked=icon==='folder';
    input.className='visually-hidden';
    input.setAttribute('data-i18n-aria-label',title);
    input.setAttribute('aria-label',t(title));
    label.setAttribute('data-i18n-title',title);
    label.title=t(title);
    label.append(input,svgFor(icon));
    $('categoryIcons').append(label);
  }
  $('addCategoryButton').addEventListener('click',()=>{
    formSession++;
    form.reset();
    name.setCustomValidity('');
    customIcon='';
    iconPreview.removeAttribute('src');
    $('customIconOption').classList.add('hidden');
    localizeText(chooseIcon.querySelector('span'),'Загрузить свою иконку');
    iconStatus.textContent='';
    chooseIcon.disabled=false;
    save.disabled=false;
    showDialog('createCategory');
  });
  chooseIcon.addEventListener('click',()=>iconInput.click());
  iconInput.addEventListener('change',async ()=>{
    const file=iconInput.files[0];
    iconInput.value='';
    if(!file)return;
    const session=formSession;
    chooseIcon.disabled=true;
    save.disabled=true;
    iconStatus.textContent=t('Подготовка иконки…');
    try{
      const image=await categoryIconData(file);
      if(session!==formSession||!$('createCategory').open)return;
      customIcon=image;
      iconPreview.src=image;
      $('customIconOption').classList.remove('hidden');
      $('customIconChoice').checked=true;
      localizeText(chooseIcon.querySelector('span'),'Заменить свою иконку');
      iconStatus.textContent='';
    }catch(error){
      if(session===formSession)iconStatus.textContent=error.message;
    }finally{
      if(session===formSession){
        chooseIcon.disabled=false;
        save.disabled=false;
      }
    }
  });
  name.addEventListener('input',()=>name.setCustomValidity(''));
  form.addEventListener('submit',async event=>{
    event.preventDefault();
    if(save.disabled)return;
    const title=name.value.trim();
    if(!title){
      name.setCustomValidity(t('Введите название'));
      name.reportValidity();
      return;
    }
    const category={id:newId(),title,icon:form.elements.icon.value,created:Date.now()};
    if(category.icon==='custom')category.image=customIcon;
    save.disabled=true;
    try{
      await txRun([CATEGORY_STORE],'readwrite',tx=>tx.objectStore(CATEGORY_STORE).add(category));
      state.categories.push(category);
      addCategoryTile(category);
      renderCategoryOrder();
      closeDialog('createCategory');
      showToast('Категория создана');
    }catch(error){showToast('Не удалось создать категорию');}
    finally{save.disabled=false;}
  });
}

function bindLanguage(){
  const toggle=$('languageToggle');
  const updateSwitch=()=>{
    const english=document.documentElement.lang==='en';
    toggle.setAttribute('aria-checked',String(english));
    $('currentLanguage').textContent=t(english?'Выбран английский':'Выбран русский');
  };
  updateSwitch();
  toggle.addEventListener('click',()=>{
    const language=document.documentElement.lang==='ru'?'en':'ru';
    document.documentElement.lang=language;
    localizeDocument();
    updateSwitch();
    for(const [id,tile] of categoryTiles){
      tile.querySelector('.category-remove')?.setAttribute('aria-label',t('Удалить категорию: {name}',{name:categoryTitle(id)}));
    }
    $('toast').classList.remove('show');
    if(state.db)render();
    try{localStorage.setItem(LANGUAGE_KEY,language);}
    catch{showToast('Не удалось запомнить язык');}
  });
}

function bindEvents(){
  bindCategories();
  bindCategoryAssignment();
  bindLanguage();
  $('brandHome').addEventListener('click',()=>{
    if($('categoryMenuButton').getAttribute('aria-expanded')==='true')$('categoryMenuButton').click();
    setMode('home');
    window.scrollTo(0,0);
  });
  $('backButton').addEventListener('click',()=>setMode('home'));
  $('emptyTrashButton').addEventListener('click',emptyTrash);
  $('restoreAllButton').addEventListener('click',restoreAll);
  $('moreButton').addEventListener('click',()=>setMode('all'));
  $('searchInput').addEventListener('input',()=>{
    clearTimeout(searchTimeout);
    searchTimeout=setTimeout(render,120);
  });
  $('clearCategoryButton').addEventListener('click',()=>{
    if(state.mode==='home')deleteRecent();
    else deleteCategory();
  });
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
  $('viewer').addEventListener('close',()=>{viewedTrashId=null;const player=$('viewerBody').querySelector('video,audio');if(player)player.pause();releaseViewer();$('viewerBody').replaceChildren();$('viewerActions').replaceChildren();});
  window.addEventListener('pagehide',event=>{
    if(event.persisted)return;
    releaseHiddenThumbs([]);
    releaseViewer();
  });
  window.addEventListener('pageshow',event=>{
    updateDayLabels();
    if(event.persisted)checkTrash();
  });
  document.addEventListener('visibilitychange',()=>{
    if(!document.hidden){updateDayLabels();checkTrash();}
  });
  updateDayLabels();
}
async function main(){
  localizeDocument();
  bindEvents();
  try{
    state.db=await openDB();
    const categories=await readCategories();
    categoryLayout=categories.find(record=>record.id===CATEGORY_LAYOUT_ID)||categoryLayout;
    state.categories=categories.filter(record=>record.id!==CATEGORY_LAYOUT_ID)
      .sort((a,b)=>a.created-b.created||a.id.localeCompare(b.id));
    state.categories.forEach(addCategoryTile);
    renderCategoryOrder();
    await refresh();
  }
  catch(error){console.error(error);$('entries').replaceChildren();const p=document.createElement('p');p.className='empty';localizeText(p,'Не удалось открыть локальную память приложения. Проверь настройки Safari.');$('entries').append(p);}
  if('serviceWorker' in navigator)navigator.serviceWorker.register('./sw.js',{scope:'./'}).catch(error=>console.info('Service Worker:',error?.message));
}
document.addEventListener('DOMContentLoaded',main,{once:true});
