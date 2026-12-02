#!/usr/bin/env python3
"""Generate source-grounded FFXIV unlock guides; official art only.
Runs outside Cloudflare, once daily in GitHub Actions. No credentials needed.
"""
import argparse, hashlib, io, json, math, re, sys, time
from pathlib import Path
from urllib.parse import urljoin, urlsplit
from urllib.request import Request, urlopen
from bs4 import BeautifulSoup
from PIL import Image, ImageDraw, ImageFont, ImageOps

ARCHIVE="https://na.finalfantasyxiv.com/lodestone/special/patchnote_log/"
HOSTS={"na.finalfantasyxiv.com","eu.finalfantasyxiv.com","img.finalfantasyxiv.com","lds-img.finalfantasyxiv.com"}
MAX=12_000_000
UA="YURA-FFXIV-Unlock-Guide/1.0"
def fetch(url, limit=MAX):
    u=urlsplit(url)
    if u.scheme!="https" or u.hostname not in HOSTS: raise ValueError("Not an official Lodestone URL")
    with urlopen(Request(url,headers={"User-Agent":UA}),timeout=18) as r:
        if urlsplit(r.geturl()).hostname not in HOSTS: raise ValueError("Unexpected redirect")
        data=r.read(limit+1)
    if len(data)>limit: raise ValueError("Source too large")
    return data

def clean(s): return re.sub(r"\s+"," ",s).strip()
def article_id(url): 
    m=re.fullmatch(r"/lodestone/topics/detail/([a-f0-9]{40})/?",urlsplit(url).path)
    return m.group(1) if m else None
def patch_links(html):
    soup=BeautifulSoup(html,"html.parser")
    result={}
    for a in soup.select("a[href]"):
        m=re.fullmatch(r"Patch\s+(\d+\.\d+)\s+Notes",clean(a.get_text(" ",strip=True)),re.I)
        if not m: continue
        url=urljoin(ARCHIVE,a["href"])
        if urlsplit(url).hostname in HOSTS and article_id(url): result[m[1]]=url
    return sorted(result.items(),key=lambda x:tuple(map(int,x[0].split("."))),reverse=True)

def images(nodes,url):
    aid=article_id(url); found=[]
    for node in nodes:
        if getattr(node,"name",None)!="img": continue
        raw=node.get("src") or node.get("data-src") or ""
        uri=urljoin(url,raw)
        u=urlsplit(uri)
        if u.scheme!="https" or u.hostname!="img.finalfantasyxiv.com": continue
        if not re.fullmatch(r"/t/"+aid+r"(?:_\d+)?\.(?:jpg|jpeg|png|webp)",u.path,re.I): continue
        if uri not in found: found.append(uri)
    return found

def blocks(soup):
    """Preserve each real h3 section and its h4 subheadings, not unrelated cards."""
    current=None
    for node in soup.descendants:
        if getattr(node,"name",None) in ("h1","h2","h3"):
            if current: yield current
            current=(clean(node.get_text(" ",strip=True)),[]) if node.name=="h3" else None
        elif current: current[1].append(node)
    if current: yield current

def subblocks(nodes):
    out=[("",[])]
    for node in nodes:
        if getattr(node,"name",None)=="h4":
            out.append((clean(node.get_text(" ",strip=True)),[]))
        else: out[-1][1].append(node)
    return out

def lines(nodes):
    result=[]
    for node in nodes:
        if getattr(node,"name",None) is not None: continue
        if not isinstance(node,str): continue
        parent=getattr(node,"parent",None)
        if not parent or parent.name in ("script","style","h3","h4"): continue
        value=clean(str(node))
        if value and value not in ("???","?") and (not result or result[-1]!=value): result.append(value)
    return result

def details(nodes):
    ls=lines(nodes)
    full=" ".join(ls)
    result=[]
    # Restrict to explicit level/ilvl, location, NPC and quest prerequisites.
    level=re.search(r"(?:Disciple of (?:War or Magic|the Hand or Land|the Hand|the Land)|Beastmaster|class or job)\s+level\s+(\d+)",full,re.I)
    ilvl=re.search(r"(?:Average )?item level\s+(\d+)(?:\s+or above)?",full,re.I)
    if level or ilvl:
        result.append(" · ".join((["Lv. "+level[1]] if level else [])+(["iLvl "+ilvl[1]+"+"] if ilvl else [])))
    loc=re.search(r"([A-Za-z][A-Za-z'’\- ]{1,55})\s*\(X:\s*([\d.]+)\s+Y:\s*([\d.]+)\)",full)
    if loc:
        # Prefer the exact location cell/line instead of adjacent prose.
        for i,ln in enumerate(ls):
            if re.search(r"\(X:\s*[\d.]+\s+Y:\s*[\d.]+\)",ln):
                if "???" in ln or ln.startswith("Speak with"):
                    explicit=re.search(r"(?:in |at )?([A-Za-z][A-Za-z'’\- ]{1,55})\s*\(X:\s*([\d.]+)\s+Y:\s*([\d.]+)\)",ln)
                    result.append(clean(explicit[0]).removeprefix("in ").removeprefix("at ") if explicit else ln[:130])
                else: result.append(ln[:130])
                if i+1<len(ls) and re.fullmatch(r"[A-Za-z][A-Za-z'’\- ]{1,60}",ls[i+1]) and not re.search(r"level|requirement|players|party size|time limit",ls[i+1],re.I):
                    result.append("NPC: "+ls[i+1])
                break
        else: result.append(clean(loc[0])[:130])
    # Extract the explicitly named prerequisite, not a copied article paragraph.
    req=re.search(r'Players must first complete (?:the )?[^.]{0,100}?quest\s+["“]([^"”]+)["”]',full,re.I)
    if req and "???" not in req[1]: result.append("Requires: "+req[1].rstrip("."))
    elif re.search(r"progress(?:ing|ion)? through the main scenario",full,re.I): result.append("MSQ progression")
    return result

def parse_cards(html,url):
    soup=BeautifulSoup(html,"html.parser")
    result=[]
    def add(category,title,parts,art_nodes,extra=()):
        title=clean(title).rstrip(".")
        if not title or title=="???" or len(title)>145: return
        if any(c["title"].casefold()==title.casefold() for c in result): return
        ds=list(dict.fromkeys([*extra,*details(parts)]))
        result.append({"category":category,"title":title,"details":ds or ["See official Patch Notes for unlock details."],"images":images(art_nodes,url)})
    for heading,nodes in blocks(soup):
        h=heading
        subs=subblocks(nodes)
        if re.search(r"^(?:New main scenario quests|New job quests|New sidequests|Chronicles of a New Era quests|New allied society quests|New custom deliver(?:y|ies) quests|New role quests|New weapon enhancement quests).+added",h,re.I):
            # Select the first visible quest per storyline, avoid spoiler ???.
            category="MAIN SCENARIO" if "main scenario" in h.lower() else "JOB QUEST" if "job quests" in h.lower() else "QUEST"
            known=[]
            for title,part in subs:
                if title and title!="???" and re.search(r"\blevel\s+\d+\b", " ".join(lines(part)),re.I) and re.search(r"\(X:\s*[\d.]+\s+Y:", " ".join(lines(part))):
                    known.append((title,part))
            if known and "Chronicles of a New Era" not in h: 
                title,part=known[0]
                add(category,title,part,nodes)
            continue
        duty=re.match(r"^A new (alliance raid dungeon|raid dungeon|dungeon|instanced dungeon|arena|deep dungeon|field operation|trial),\s*(.+?),?\s+has been added",h,re.I)
        if duty:
            kind,title=duty.groups()
            title=re.sub(r",+$","",title).strip()
            category={"alliance raid dungeon":"ALLIANCE RAID","raid dungeon":"RAID","arena":"PVP","trial":"TRIAL"}.get(kind.lower(),kind.upper())
            # Duty requirements first, then first real unlock quest subsection.
            chosen=next(((name,part) for name,part in subs if name and name!="???" and name!="Requirements" and re.search(r"\(X:", " ".join(lines(part)))),None)
            parts=subs[0][1]+(chosen[1] if chosen else next((part for name,part in subs if name=="???"),[]))
            add(category,title,parts,nodes,("Quest: "+chosen[0],) if chosen else ())
            continue
        if re.search(r"^(?:A new trial has been added|New trials have been added|A new unreal trial has been added)",h,re.I):
            for i,(name,part) in enumerate(subs):
                if not name or not images(part,url) or name in ("Requirements","Rewards") or name=="???": continue
                if not (re.search(r"item level|level requirement|Raid Finder", " ".join(lines(part)),re.I)): continue
                follow=[]
                for name2,part2 in subs[i+1:]:
                    if images(part2,url) and name2 not in ("Requirements","???"): break
                    if name2 in ("Requirements","???"): follow+=part2
                category="UNREAL TRIAL" if "(Unreal)" in name else "EXTREME TRIAL" if "(Extreme)" in name else "TRIAL"
                add(category,name,part+follow,part)
            continue
        # Named limited job and exclusive duty; do not treat balance changes,
        # roulette additions, furniture or hotfix corrections as unlocks.
        special=re.match(r"^The (.+?)(?:, a duty exclusive to [^,]+,| job) has been added\.?$",h,re.I)
        if special:
            title=special[1]
            if " job has" in h:
                # The named job's starter quest is already captured above.
                if any(c["category"]=="JOB QUEST" for c in result): continue
            add("NEW JOB" if " job has" in h else "NEW DUTY",title,nodes,nodes)
    return result,images(soup.find_all("img"),url)

def font(size,bold=False,serif=False):
    family="DejaVuSerif-Bold" if serif else "DejaVuSans-Bold" if bold else "DejaVuSans"
    return ImageFont.truetype("/usr/share/fonts/truetype/dejavu/"+family+".ttf",size)
def wrap(draw,text,f,width):
    result=[]
    for paragraph in text.splitlines():
        line=""
        for word in paragraph.split():
            candidate=(line+" "+word).strip()
            if line and draw.textlength(candidate,font=f)>width: result.append(line);line=word
            else: line=candidate
        if line: result.append(line)
    return result
def place_text(draw,text,xy,w,h,size,color,bold=False,serif=False,center=False):
    while size>=16:
        f=font(size,bold,serif); ls=wrap(draw,text,f,w); step=int(size*1.25)
        if len(ls)*step<=h: break
        size-=1
    if len(ls)*step>h: raise ValueError("Text does not fit: "+text[:70])
    x,y=xy
    for ln in ls:
        dx=(w-draw.textlength(ln,font=f))/2 if center else 0
        draw.text((x+dx,y),ln,font=f,fill=color,stroke_width=1,stroke_fill="#10141c")
        y+=step
    return y
def get_art(urls,hero=False):
    for url in urls[:5]:
        try:
            img=Image.open(io.BytesIO(fetch(url))).convert("RGB")
            if img.width>=440 and img.height>=(100 if hero else 230): return img
        except Exception as exc: print("Image unavailable:",type(exc).__name__)
    return None
def gradient(img,left=220,right=10):
    w,h=img.size
    overlay=Image.new("RGBA",(w,h))
    line=Image.new("RGBA",(w,1))
    line.putdata([(10,15,23,int(left+(right-left)*i/max(1,w-1))) for i in range(w)])
    overlay=line.resize((w,h))
    return Image.alpha_composite(img.convert("RGBA"),overlay)
def render(version,cards,hero,dest):
    # Dynamic, balanced 3 + center + 3 style; longer patches can use more rows.
    count=len(cards); cols=2 if count>1 else 1; rows=math.ceil(count/cols)
    width=1920;height=max(1080,rows*320+64);gap=22; margin=24; center=600
    canvas=Image.new("RGB",(width,height),"#151b26")
    mid=Image.new("RGB",(center,height-52),"#222b38")
    if hero:
        # Use the actual official banner unaltered in content: a softly cropped
        # background and a full-width inset, never fabricated central artwork.
        mid=ImageOps.fit(hero,mid.size)
        mid=gradient(mid,105,105).convert("RGB")
        hero_fit=ImageOps.contain(hero,(center-24,340))
        mid.paste(hero_fit,((center-hero_fit.width)//2,70))
    canvas.paste(mid,((width-center)//2,0))
    draw=ImageDraw.Draw(canvas)
    center_x=(width-center)//2+20
    place_text(draw,"FINAL FANTASY XIV",(center_x,height//2-20),center-40,46,29,"#f1e9d8",True,True,True)
    place_text(draw,"PATCH "+version,(center_x,height//2+45),center-40,112,72,"#f0ca82",True,True,True)
    place_text(draw,"UNLOCK GUIDE",(center_x,height//2+145),center-40,80,40,"#ffffff",True,True,True)
    panel_w=(width-center-4*gap)//2;panel_h=(height-64-2*margin-(rows-1)*gap)//rows
    for i,card in enumerate(cards):
        side=0 if i<rows else 1;row=i if side==0 else i-rows
        x=margin if side==0 else width-margin-panel_w;y=margin+row*(panel_h+gap)
        img=get_art(card["images"])
        panel=ImageOps.fit(img,(panel_w,panel_h)) if img else Image.new("RGB",(panel_w,panel_h),"#28323f")
        panel=gradient(panel).convert("RGB"); canvas.paste(panel,(x,y))
        draw=ImageDraw.Draw(canvas);draw.rectangle((x,y,x+panel_w-1,y+panel_h-1),outline="#76634a",width=1)
        tx=x+18;tw=panel_w-36
        yy=place_text(draw,card["category"],(tx,y+14),tw,34,23,"#e7bc77",True)
        yy=place_text(draw,card["title"],(tx,yy+5),tw,110,38,"#ffffff",True,True)
        place_text(draw,"\n".join(card["details"]),(tx,yy+10),tw,max(45,y+panel_h-16-yy-10),27,"#f4eee6")
    draw=ImageDraw.Draw(canvas)
    place_text(draw,"YURA  •  FAN-MADE UNLOCK GUIDE  •  OFFICIAL ART © SQUARE ENIX  •  THE LODESTONE",(24,height-42),width-48,34,18,"#b6bbc3",center=True)
    canvas.save(dest,format="PNG",optimize=True)

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--out",type=Path,required=True)
    parser.add_argument("--limit",type=int,default=3)
    args=parser.parse_args();out=args.out;out.mkdir(parents=True,exist_ok=True)
    mf=out/"manifest.json"
    manifest=json.loads(mf.read_text()) if mf.exists() else {"schema":1,"patches":{}}
    links=patch_links(fetch(ARCHIVE,4_000_000))
    if not links: raise RuntimeError("No official numbered patch articles found")
    for version,url in links[:args.limit]:
        old=manifest["patches"].get(version)
        if old and old.get("status") in ("ready","no-unlocks"): continue
        print("Checking Patch",version,url,flush=True)
        html=fetch(url,8_000_000)
        cards,art=parse_cards(html,url)
        if not cards:
            print("No matching unlock sections:",version,flush=True)
            # Do not silently classify an unreadable or radically changed
            # page as an ordinary patch; require a genuine patch structure.
            soup=BeautifulSoup(html,"html.parser")
            if not any(re.search(r"^Patch\s+"+re.escape(version)+r"\s+Notes",clean(h.get_text(" ",strip=True)),re.I) for h in soup.select("h1,h2,title")) or len(list(blocks(soup)))<3:
                raise RuntimeError("Patch structure not recognized")
            manifest["patches"][version]={"version":version,"source":url,"status":"no-unlocks"}
            continue
        if len(cards)>12: raise RuntimeError("Too many sections for current layout; do not silently omit content")
        print("Panels:",json.dumps([{"category":c["category"],"title":c["title"],"details":c["details"],"images":len(c["images"])} for c in cards],ensure_ascii=False),flush=True)
        # Lodestone article hero is a wide banner (often under 230px tall).
        # Identify it by the exact article filename rather than the first icon.
        aid=article_id(url)
        hero_urls=[a for a in art if re.fullmatch(r"/t/"+aid+r"\.(?:jpg|jpeg|png|webp)",urlsplit(a).path,re.I)]
        hero=get_art(hero_urls,hero=True)
        if hero is None: raise RuntimeError("Official hero image unavailable")
        tmp=out/"guide-tmp.png"
        render(version,cards,hero,tmp)
        digest=hashlib.sha256(tmp.read_bytes()).hexdigest()[:16]
        rel=f"guides/{version}/{digest}.png";target=out/rel;target.parent.mkdir(parents=True,exist_ok=True);tmp.replace(target)
        manifest["patches"][version]={"version":version,"source":url,"status":"ready","panels":len(cards),"path":rel}
    mf.write_text(json.dumps(manifest,ensure_ascii=False,indent=2)+"\n")
if __name__=="__main__": main()
