slug=$1; kind=$2; d=$3; fr=$((d*30))
ffmpeg -y -loglevel error -loop 1 -i out2/story-$slug.jpg -i vid/$slug.wav -t $d \
 -vf "scale=1620:2880,zoompan=z='1+0.07*on/$fr':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=$fr:s=1080x1920:fps=30,fade=t=in:st=0:d=0.6,fade=t=out:st=$((d-1)):d=0.8,format=yuv420p" \
 -af "afade=t=in:d=0.5,afade=t=out:st=$((d-2)):d=2,loudnorm=I=-16:TP=-1.5" \
 -c:v libx264 -profile:v high -crf 20 -preset fast -r 30 -c:a aac -b:a 160k -ar 44100 -movflags +faststart -shortest vid/$kind-$slug.mp4
