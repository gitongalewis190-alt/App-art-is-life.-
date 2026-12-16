from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps
WALL=(247,245,241); INK=(34,34,36); GREY=(128,126,122)
FD="/usr/share/fonts/truetype/liberation/LiberationSerif-%s.ttf"
def F(style,sz): return ImageFont.truetype(FD%style,sz)
A='/home/user/art-is-life/assets/artworks/'
def repo(f,b):
    im=ImageOps.exif_transpose(Image.open(A+f+".jpg")).convert("RGB"); w,h=im.size
    return im.crop((int(b[0]*w),int(b[1]*h),int(b[2]*w),int(b[3]*h)))
def new(s): return Image.open(f"new/{s}-src.png").convert("RGB")
def nb(s,b): return new(s).crop(b)
def nq(s,nw,sw,se,ne,out): return new(s).transform(out,Image.QUAD,(*nw,*sw,*se,*ne),Image.BICUBIC)
ART=[ # slug, title, image
 ("dawn-of-the-gentle-giant","Dawn of the Gentle Giant",repo("giant",(0.025,0.00,0.985,0.915))),
 ("kingship-and-kindness","Kingship & Kindness",repo("kingship",(0.062,0.028,0.958,0.893))),
 ("resilience","Resilience",repo("resilience",(0.097,0.06,0.862,0.972))),
 ("neck-to-neck","Neck to Neck",repo("neck_to_neck",(0.03,0.02,0.972,0.928))),
 ("the-sovereign-silence","The Sovereign Silence",repo("sovereign",(0.0,0.02,1.0,0.985))),
 ("parrot-river",None,nq("parrot-river",(32,592),(36,1218),(794,1190),(780,590),(760,630))),
 ("indigo-panther",None,nb("indigo-panther",(31,53,735,715))),
 ("boy-at-sunset",None,nb("boy-at-sunset",(85,20,634,1040))),
 ("fruit-basket",None,nb("fruit-basket",(125,194,697,685))),
 ("lion-headphones","Kinship of the Canopy",nb("lion-headphones",(29,145,791,880))),
 ("mountain-cabin",None,nb("mountain-cabin",(31,541,669,945))),
]
def fit(im,mw,mh):
    r=min(mw/im.width,mh/im.height); return im.resize((round(im.width*r),round(im.height*r)),Image.LANCZOS)
def spaced(d,xy_center,txt,font,fill,track=3):
    w=sum(d.textlength(ch,font=font)+track for ch in txt)-track; x=xy_center[0]-w/2
    for ch in txt: d.text((x,xy_center[1]),ch,font=font,fill=fill); x+=d.textlength(ch,font=font)+track
def place(canvas,p,cx,top,blur=26,off=16,alpha=70):
    sh=Image.new("RGBA",(p.width+160,p.height+160),(0,0,0,0)); ImageDraw.Draw(sh).rectangle((80,80+off,80+p.width,80+off+p.height),fill=(0,0,0,alpha))
    sh=sh.filter(ImageFilter.GaussianBlur(blur)); x=cx-p.width//2
    canvas.paste(sh,(x-80,top-80),sh); canvas.paste(p,(x,top))
    ImageDraw.Draw(canvas).rectangle((x-1,top-1,x+p.width,top+p.height),outline=(226,223,218),width=1)
def label(d,cx,y,title,scale=1.0):
    if title:
        f=F("Italic",int(40*scale)); w=d.textlength(title,font=f); d.text((cx-w/2,y),title,font=f,fill=INK); y+=int(62*scale)
    spaced(d,(cx,y),"ORIGINAL PAINTING  ·  LEWIS GITONGA",F("Regular",int(21*scale)),GREY,track=int(4*scale))
def feed(im,title):
    c=Image.new("RGB",(1080,1350),WALL); p=fit(im,900,1020)
    lab=(62 if title else 0)+26; gap=70; top=max(60,(1350-(p.height+gap+lab))//2-8)
    place(c,p,540,top); d=ImageDraw.Draw(c); label(d,540,top+p.height+gap,title); return c
def story(im,title):
    c=Image.new("RGB",(1080,1920),WALL); p=fit(im,880,1180)
    lab=(62 if title else 0)+26; gap=76; top=max(270,(1920-(p.height+gap+lab))//2-20)
    place(c,p,540,top,blur=30,off=18); d=ImageDraw.Draw(c); label(d,540,top+p.height+gap,title); return c
tiles=[]
for slug,title,im in ART:
    fd=feed(im,title); fd.save(f"out2/feed-{slug}.jpg","JPEG",quality=94,optimize=True,subsampling=0)
    st=story(im,title); st.save(f"out2/story-{slug}.jpg","JPEG",quality=94,optimize=True,subsampling=0)
    tiles.append((fd,st))
for name,idx in [("prevA",range(0,6)),("prevB",range(6,11))]:
    idx=list(idx); S=Image.new("RGB",(len(idx)*330+10,400+10+569+20),(120,120,120))
    for k,i in enumerate(idx):
        S.paste(tiles[i][0].resize((320,400)),(10+k*330,10)); S.paste(tiles[i][1].resize((320,569)),(10+k*330,420))
    S.save(f"{name}.jpg",quality=90)
print("done",len(ART))
