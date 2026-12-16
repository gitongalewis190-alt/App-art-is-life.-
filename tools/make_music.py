# 11 unique, calm, original tracks (pure synthesis; no samples => no third-party rights).
import numpy as np, wave
SR=44100
def T(d): return np.arange(int(SR*d))/SR
def mf(n): return 440*2**((n-69)/12)
def lp(x,k):  # one-pole lowpass
    a=np.exp(-2*np.pi*k/SR); y=np.zeros_like(x); s=0.0
    for i in range(len(x)): s=a*s+(1-a)*x[i]; y[i]=s
    return y
def v_pad(f,d):
    t=T(d); w=sum(np.sin(2*np.pi*f*(1+c)*t+p) for c,p in [(0,0),(.004,1),(-.004,2)])/3+.25*np.sin(2*np.pi*f*2*t)
    return w*np.minimum(1,t/1.5)*np.minimum(1,(d-t)/1.8)
def v_strings(f,d):
    t=T(d); w=sum((2*((f*(1+c)*t)%1)-1) for c in (0,.003,-.003,.006))/4
    return lp(w,1400)*np.minimum(1,t/1.2)*np.minimum(1,(d-t)/1.5)
def v_piano(f,d):
    t=T(d); m=2*np.exp(-t*3); w=np.sin(2*np.pi*f*t+m*np.sin(2*np.pi*f*t))+.3*np.sin(2*np.pi*f*2*t)*np.exp(-t*3)
    return w*np.minimum(1,t/.005)*np.exp(-t*1.1)
def v_rhodes(f,d):
    t=T(d); w=np.sin(2*np.pi*f*t+1.2*np.exp(-t*5)*np.sin(2*np.pi*f*t*14))+.5*np.sin(2*np.pi*f*t)
    return w*(1+.15*np.sin(2*np.pi*4.5*t))*np.minimum(1,t/.01)*np.exp(-t*1.4)
def v_kalimba(f,d):
    t=T(d); w=np.sin(2*np.pi*f*t)+.3*np.sin(2*np.pi*f*5.4*t)*np.exp(-t*20)
    return w*np.minimum(1,t/.003)*np.exp(-t*3.5)
def v_marimba(f,d):
    t=T(d); w=np.sin(2*np.pi*f*t)+.5*np.sin(2*np.pi*f*3.9*t)*np.exp(-t*12)
    return w*np.minimum(1,t/.003)*np.exp(-t*5)
def v_musicbox(f,d):
    t=T(d); w=np.sin(2*np.pi*f*t)+.35*np.sin(2*np.pi*f*2.76*t)*np.exp(-t*8)+.2*np.sin(2*np.pi*f*5.4*t)*np.exp(-t*12)
    return w*np.minimum(1,t/.002)*np.exp(-t*2.5)
def v_guitar(f,d):  # Karplus-Strong
    n=int(SR*d); N=int(SR/f); buf=np.random.default_rng(int(f)).uniform(-1,1,N); out=np.zeros(n)
    for i in range(n):
        out[i]=buf[i%N]; buf[i%N]=.5*(buf[i%N]+buf[(i+1)%N])*.9965
    return out
def v_drone(f,d):
    t=T(d); return (np.sin(2*np.pi*f*t)+.4*np.sin(2*np.pi*f*1.5*t+1))*np.minimum(1,t/3)*np.minimum(1,(d-t)/3)
def kick(): t=T(.35); return np.sin(2*np.pi*(50+90*np.exp(-t*30))*t)*np.exp(-t*9)
def snare(): t=T(.25); r=np.random.default_rng(1).normal(size=len(t)); return lp(r,5000)*np.exp(-t*18)*.7
def hat(): t=T(.06); r=np.random.default_rng(2).normal(size=len(t)); return (r-lp(r,6000))*np.exp(-t*60)*.35
def shaker(): t=T(.12); r=np.random.default_rng(3).normal(size=len(t)); return (r-lp(r,4000))*np.sin(np.pi*np.minimum(1,t/.12))**2*.3
def drum(): return np.sin(2*np.pi*95*T(.3))*np.exp(-T(.3)*12)
def put(o,w,t0,g):
    i=int(t0*SR)
    if i<len(o): s=w[:len(o)-i]; o[i:i+len(s)]+=s*g
def reverb(x,sec,mix):
    n=int(SR*sec); ir=np.random.default_rng(7).normal(size=n)*np.exp(-np.arange(n)/(SR*sec/4)); ir=lp(ir,3500)
    from numpy.fft import rfft,irfft
    L=len(x)+n; y=irfft(rfft(x,L)*rfft(ir,L),L)[:len(x)]; y/=np.abs(y).max()+1e-9
    return x*(1-mix)+y*np.abs(x).max()*mix
def build(name,bpm,chords,voices,pattern,drums=None,rev=(2.5,.35),dur=24,pad=None,bass=None):
    o=np.zeros(int(SR*dur)); beat=60/bpm; bar=beat*4
    for b in range(int(dur/bar)+1):
        ch=chords[b%len(chords)]; t0=b*bar
        if pad:
            for n in ch: put(o,pad[0](mf(n-12 if pad[0] is not v_strings else n),bar+1.8),t0,pad[1])
        if bass: put(o,v_drone(mf(ch[0]-24),bar+1),t0,bass)
        for k,(step,deg,oct_,g) in enumerate(pattern):
            n=ch[deg%len(ch)]+12*oct_; put(o,voices(mf(n),3.0),t0+step*beat/2,g)
        if drums:
            for step,fn,g in drums: put(o,fn(),t0+step*beat/2,g)
    o=reverb(o,*rev); fade=np.minimum(1,np.arange(len(o))/(SR*1.5))*np.minimum(1,(len(o)-np.arange(len(o)))/(SR*3.5))
    o*=fade; o/=np.abs(o).max()/.75
    st=np.stack([o,np.roll(o,int(SR*.011))],1)
    with wave.open(f"vid/{name}.wav","wb") as w:
        w.setnchannels(2);w.setsampwidth(2);w.setframerate(SR);w.writeframes((st*32767).astype('<i2').tobytes())
    print("built",name)
ARP=lambda *s:[(i*1.0,d,o,g) for i,(d,o,g) in enumerate(s)]
# slug: genre / mood
build("dawn-of-the-gentle-giant",60,[[50,54,57,64],[55,59,62,69],[52,55,59,66],[57,61,64,71]],v_musicbox,[(0,0,1,.35),(3,2,1,.3),(6,1,2,.28)],pad=(v_pad,.17),rev=(3.2,.45))        # ambient dawn, music-box
build("kingship-and-kindness",66,[[48,55,60,64],[53,57,60,65],[55,59,62,67],[45,52,57,60]],v_piano,[(0,0,1,.3),(4,2,1,.22),(8,1,2,.2)],pad=(v_strings,.2),rev=(3.5,.4))     # cinematic warm strings + piano
build("resilience",58,[[45,52,57,60],[41,48,53,57],[48,55,60,64],[43,50,55,59]],v_piano,[(0,0,1,.35),(2,2,1,.25),(4,1,2,.25),(6,3,2,.2)],pad=(v_pad,.12),rev=(3,.4))       # slow solo piano, hopeful
build("neck-to-neck",84,[[52,55,59,62],[57,60,64,67],[50,54,57,60],[55,59,62,66]],v_kalimba,[(0,0,1,.4),(2,2,1,.3),(3,1,2,.3),(5,3,1,.3),(6,2,2,.3)],drums=[(0,drum,.35),(3,drum,.2),(4,drum,.3),(6,shaker,.25),(7,shaker,.2)],rev=(1.8,.28))  # afro-chill kalimba + soft hand drum
build("the-sovereign-silence",48,[[38,45,52,57],[36,43,50,55]],v_piano,[(0,0,2,.14),(8,2,2,.12)],pad=(v_pad,.2),bass=.25,rev=(5,.55))                                        # minimal drone, near-silence
build("parrot-river",92,[[60,64,67,71],[57,60,64,67],[53,57,60,64],[55,59,62,67]],v_marimba,[(0,0,1,.35),(1,2,1,.25),(3,1,2,.3),(4,3,1,.25),(6,2,2,.3),(7,1,1,.25)],drums=[(0,shaker,.3),(2,shaker,.2),(4,shaker,.3),(6,shaker,.2)],rev=(1.6,.25))  # tropical marimba, light
build("indigo-panther",70,[[50,57,60,64],[43,50,55,58],[48,55,59,62],[45,52,57,61]],v_rhodes,[(0,0,1,.3),(3,2,1,.22),(6,1,2,.2)],pad=(v_pad,.1),drums=[(0,kick,.4),(4,snare,.3),(2,hat,.3),(6,hat,.3),(8,kick,.35),(12,snare,.3),(10,hat,.3),(14,hat,.3)],bass=.12,rev=(2.4,.3))  # late-night lo-fi jazz
build("boy-at-sunset",72,[[57,64,69,72],[53,60,65,69],[48,55,60,64],[55,62,67,71]],v_guitar,[(0,0,0,.4),(1,1,0,.28),(2,2,0,.3),(3,1,0,.25),(4,3,0,.3),(5,2,0,.25),(6,1,0,.28),(7,2,0,.25)],pad=(v_strings,.1),rev=(2.8,.35))  # nostalgic fingerstyle guitar
build("fruit-basket",96,[[60,64,67,71],[62,65,69,72],[55,59,62,65],[60,64,67,71]],v_kalimba,[(0,0,2,.3),(1,2,1,.25),(2,1,2,.3),(3,3,1,.2),(4,2,2,.3),(5,1,1,.2),(6,0,2,.3),(7,2,1,.2)],drums=[(0,shaker,.25),(2,hat,.2),(4,shaker,.25),(6,hat,.2)],rev=(1.5,.25))  # bright light bossa-ish
build("lion-headphones",78,[[48,55,59,64],[53,60,64,67],[45,52,57,60],[55,62,65,69]],v_rhodes,[(0,0,1,.3),(2,2,1,.2),(5,1,2,.22)],pad=(v_pad,.1),drums=[(0,kick,.5),(4,snare,.35),(2,hat,.25),(6,hat,.3),(7,hat,.2),(8,kick,.4),(10,kick,.3),(12,snare,.35),(14,hat,.3)],bass=.14,rev=(2,.28))  # calm lo-fi hip-hop
build("mountain-cabin",64,[[55,59,62,67],[48,52,55,60],[50,54,57,62],[52,55,59,64]],v_guitar,[(0,0,0,.4),(2,2,0,.3),(4,1,0,.3),(6,3,0,.28)],pad=(v_pad,.12),rev=(3,.4))                         # warm folk, fireside
