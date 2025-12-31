FROM debian:trixie
RUN apt update -y
RUN apt install less vim htop screenfetch figlet build-essential cowsay -y
RUN id -u guest >/dev/null 2>&1 || useradd -m -s /bin/bash guest
USER guest
WORKDIR /home/guest/
RUN mkdir media
COPY .bashrc .bashrc
COPY public/media/ media/