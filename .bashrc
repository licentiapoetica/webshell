bind 'set enable-bracketed-paste off'
alias ls='ls -1 --color=auto'
export PS2=''
shopt -s checkwinsize
stty -onlcr -ocrnl
stty -echoctl
PS1='\r\[\033[35m\]\u@\h \[\033[34m\]\w\[\033[0m\]\$ '
alias neofetch='screenfetch'
PROMPT_COMMAND='echo -ne "\033]777;PWD:$(pwd)\007"'
alias ll='ls -la'