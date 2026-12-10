"""Apply a source-bound, UI-only overlay after the original Pages release verification."""
import base64, hashlib, io, json, sys, tarfile
from pathlib import Path, PurePosixPath
from html.parser import HTMLParser

ROOT=Path(__file__).resolve().parent
SITE=Path(sys.argv[1])
BASE=Path(sys.argv[2])
sha=lambda raw:hashlib.sha256(raw).hexdigest()
read=lambda p:json.loads(p.read_bytes())
digest=lambda obj:sha(json.dumps(obj,ensure_ascii=False,separators=(',',':')).encode())

def protected():
 result={}
 for folder in ('gvr','torgi','archives'):
  paths=sorted((p.relative_to(SITE).as_posix(),sha(p.read_bytes())) for p in (SITE/'data'/folder).rglob('*') if p.is_file())
  assert paths
  result[folder]={'files':len(paths),'sha256':digest(paths)}
 return result

def allowed(name):
 p=PurePosixPath(name)
 return not p.is_absolute() and '..' not in p.parts and str(p)==name and (name=='release.json' or name.startswith(('_next/static/','karta-gvr/'))) and not name.startswith('karta-gvr/kazan-trial/')

class MapHtml(HTMLParser):
 def __init__(self):super().__init__();self.ignore=0;self.text=[];self.assets=[]
 def handle_starttag(self,tag,attrs):
  if tag in ('script','style'):self.ignore+=1
  for k,v in attrs:
   if k in ('href','src') and v and v.startswith('/_next/static/'):self.assets.append(v.split('?')[0])
 def handle_endtag(self,tag):
  if tag in ('script','style'):self.ignore=max(0,self.ignore-1)
 def handle_data(self,data):
  if not self.ignore:self.text.append(data)

def main():
 m=read(ROOT/'manifest.json')
 assert m['schema']==1 and m['kind']=='gvr-ui-only'
 if sha(BASE.read_bytes())!=m['baseArchiveSha256']:
  print('UI overlay belongs to earlier baseline; not applied')
  return
 assert read(SITE/'release.json')==m['baseRelease']
 assert {**m['release'],'releaseId':m['baseRelease']['releaseId']}==m['baseRelease']
 assert m['release']['releaseId']!=m['baseRelease']['releaseId']
 assert protected()==m['protectedData'], 'Baseline data differ from verified build'
 index=read(SITE/'data/gvr/map/manifest.json')
 assert all(index['counts'][key]==value for key,value in m['counts'].items())
 assert index['sourceSha256']==m['release']['gvrSourceSha256']
 chunks=[]
 for e in m['parts']:
  assert PurePosixPath(e['file']).name==e['file']
  raw=(ROOT/e['file']).read_bytes()
  assert len(raw)==e['bytes'] and sha(raw)==e['sha256']
  chunks.append(raw)
 archive=base64.b64decode(b''.join(chunks),validate=True)
 assert len(archive)==m['archiveBytes'] and sha(archive)==m['archiveSha256']
 files={e['file']:e for e in m['files']}
 assert len(files)==len(m['files']) and all(allowed(name) for name in files)
 pending={}
 with tarfile.open(fileobj=io.BytesIO(archive),mode='r:gz') as tar:
  members=tar.getmembers()
  assert len(members)==len(files) and {e.name for e in members}==set(files)
  for member in members:
   assert member.isfile() and allowed(member.name)
   raw=tar.extractfile(member).read()
   e=files[member.name]
   assert len(raw)==e['bytes'] and sha(raw)==e['sha256']
   if member.name.endswith(('.html','.js')):assert b'chatgpt.site' not in raw and b'signin-with-chatgpt' not in raw
   pending[member.name]=raw
 assert json.loads(pending['release.json'])==m['release']
 html=pending['karta-gvr/index.html'].decode('utf-8')
 parser=MapHtml();parser.feed(html)
 visible=' '.join(parser.text)
 assert all(label in visible for label in ('Карта ГВР России','Слои карты','Фильтры','Условные обозначения','Расчётный слой (не ГВР)'))
 assert 'Торги' not in visible and 'Торгов' not in visible
 assert m['release']['releaseId'] in html
 assert parser.assets
 for asset in parser.assets:
  name=asset.lstrip('/')
  assert name in pending or (SITE/name).is_file()
 for name,raw in pending.items():
  p=SITE/name
  if name.startswith('_next/static/') and p.is_file():
   assert p.read_bytes()==raw, f'Conflicting immutable asset {name}'
  p.parent.mkdir(parents=True,exist_ok=True)
  p.write_bytes(raw)
 assert protected()==m['protectedData'], 'Protected data unexpectedly changed'
 print('Verified and applied GVR UI release',m['release']['releaseId'],'with',len(files),'frontend files; data byte-identical')

if __name__=='__main__':main()
