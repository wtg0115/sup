#include "relay.h"
#include <stdio.h>
#include <string.h>

void input_init(InputLexer *l,InputNote note,void *context) {
    memset(l,0,sizeof *l);l->note=note;l->context=context;
}
void input_boundary(InputLexer *l,bool blocked) {
    if(l->length && !l->discard) {
        l->note(l->context,K_UNKNOWN,"unknown",l->pending,l->length,true,false);
        l->discard=true;
    }
    l->blocked=blocked;
}
void input_ownership(InputLexer *l,bool blocked) {
    if(l->blocked!=blocked) input_boundary(l,blocked);
}
static void emit(InputLexer *l,InputKind kind,const char *shape,const unsigned char *b,size_t n,bool enter) {
    if(l->discard) return;
    bool drop=l->blocked && kind!=K_FOCUS && kind!=K_REPLY;
    l->note(l->context,kind,shape,b,n,drop,enter);
}
/* 0 means a valid incomplete prefix, -1 means invalid; scalar size otherwise. */
static int scalar(const unsigned char *b,size_t n) {
    if(!n) return 0;
    if(b[0]<128) return 1;
    size_t need;uint32_t v,min;
    if(b[0]>=0xc2 && b[0]<=0xdf) { need=2;v=b[0]&31;min=128; }
    else if(b[0]>=0xe0 && b[0]<=0xef) { need=3;v=b[0]&15;min=2048; }
    else if(b[0]>=0xf0 && b[0]<=0xf4) { need=4;v=b[0]&7;min=65536; }
    else return -1;
    for(size_t i=1;i<need && i<n;i++) { if((b[i]&192)!=128) return -1; v=(v<<6)|(b[i]&63); }
    if(n<need) return 0;
    return v<min || v>0x10ffff || (v>=0xd800 && v<=0xdfff)?-1:(int)need;
}
static void text(InputLexer *l,const unsigned char *b,size_t n,size_t chars) {
    char shape[32];bool enter=n==1 && b[0]==13;
    if(enter) strcpy(shape,"enter");
    else if(n==1 && (b[0]==8 || b[0]==127)) strcpy(shape,"backspace");
    else if(n==1 && b[0]==9) strcpy(shape,"tab");
    else if(chars==1) strcpy(shape,n==1 && b[0]<32?"control":"char");
    else snprintf(shape,sizeof shape,"text:%zu",chars);
    emit(l,K_KEYBOARD,shape,b,n,enter);
}
static bool digits(const unsigned char *b,size_t n,size_t *pos,uint64_t *v) {
    size_t begin=*pos;*v=0;
    while(*pos<n && b[*pos]>='0' && b[*pos]<='9') {
        unsigned d=b[(*pos)++]-'0';if(*v>(SAFE_INTEGER-d)/10) return false; *v=*v*10+d;
    }
    return *pos>begin;
}
static bool list(const unsigned char *b,size_t n,size_t *count) {
    size_t p=0;uint64_t v;*count=0;
    do { if(!digits(b,n,&p,&v)) return false;(*count)++; if(p==n) return true; } while(b[p++]==';');
    return false;
}
static InputKind mouse(uint64_t b) {
    if((b&64) && !(b&128)) return K_MOUSE_WHEEL;
    return b&32?K_MOUSE_MOVE:K_MOUSE_CLICK;
}
static bool reply(const unsigned char *b,size_t n,unsigned char final) {
    size_t count=0;
    if(final=='R' || final=='c' || final=='n' || final=='u') {
        bool question=n && b[0]=='?'; bool greater=n && b[0]=='>';
        if(question || (greater && final=='c')) { b++;n--; }
        else if(greater) return false;
        if(!list(b,n,&count)) return false;
        if(final=='u') return question && count==1;
        if(final=='n') return question || count==1;
        return true;
    }
    if(final=='y' && n && b[n-1]=='$') {
        n--;if(n && b[0]=='?') { b++;n--; }
        return list(b,n,&count) && count==2;
    }
    return false;
}
/* Classify only a complete VT token. Never forward a partial prefix. */
static bool vt(InputLexer *l) {
    unsigned char *b=l->pending;size_t n=l->length;
    if(n<2) return false;
    InputKind kind=K_KEYBOARD;const char *shape="esc";char csi[8];
    if(b[1]=='[') {
        if(n<3) return false;
        if(b[2]=='M') { if(n<6) return false;kind=b[3]>=32?mouse(b[3]-32):K_UNKNOWN;shape=kind==K_UNKNOWN?"unknown":"mouse"; }
        else {
            unsigned char final=b[n-1];
            if(final<0x40 || final>0x7e) return false;
            size_t count=0;
            if(n==3 && (final=='I' || final=='O')) { kind=K_FOCUS;shape="focus"; }
            else if(b[2]=='<' && (final=='M' || final=='m')) {
                size_t p=3;uint64_t button,x,y;
                if(digits(b,n-1,&p,&button) && p<n-1 && b[p++]==';' && digits(b,n-1,&p,&x) && p<n-1 && b[p++]==';' && digits(b,n-1,&p,&y) && p==n-1) { kind=mouse(button);shape="mouse"; }
                else { kind=K_UNKNOWN;shape="unknown"; }
            } else if(reply(b+2,n-3,final)) { kind=K_REPLY;shape="reply"; }
            else {
                /* Overflow in any digit run is unknown, even in a non-reply CSI. */
                bool overflow=false;
                for(size_t p=2;p<n-1;) {
                    if(b[p]>='0' && b[p]<='9') { uint64_t v;if(!digits(b,n-1,&p,&v)) { overflow=true;break; } }
                    else p++;
                }
                (void)count;
                if(overflow) { kind=K_UNKNOWN;shape="unknown"; }
                else { snprintf(csi,sizeof csi,"csi:%c",final);shape=csi; }
            }
        }
    } else if(b[1]=='O') { if(n<3) return false;shape="ss3"; }
    else if(b[1]==']' || b[1]=='P') {
        bool st=n>=4 && b[n-2]==27 && b[n-1]=='\\';
        bool bel=b[1]==']' && b[n-1]==7;
        if(!st && !bel) return false;
        size_t end=n-(st?2:1);bool ok=true;
        for(size_t i=2;i<end;i++) if(b[i]==27 || (b[1]==']' && b[i]==7)) ok=false;
        if(b[1]==']') {
            size_t p=2;uint64_t code,index;
            ok=ok && digits(b,end,&p,&code) && p<end && b[p++]==';';
            if(ok && code==4) ok=digits(b,end,&p,&index) && p<end && b[p++]==';';
            else if(ok) ok=code>=10 && code<=12;
        }
        kind=ok?K_REPLY:K_UNKNOWN;shape=ok?"reply":"unknown";
    }
    emit(l,kind,shape,b,n,false);return true;
}
void input_flush(InputLexer *l,uint64_t now) {
    if(!l->length || now<l->started || now-l->started<150) return;
    bool esc=l->length==1 && l->pending[0]==27;
    emit(l,esc?K_KEYBOARD:K_UNKNOWN,esc?"esc":"unknown",l->pending,l->length,false);
    l->length=0;l->discard=false;
}
void input_feed(InputLexer *l,const unsigned char *b,size_t n,uint64_t now) {
    input_flush(l,now);
    size_t p=0;
    while(p<n) {
        if(l->length) {
            l->pending[l->length++]=b[p++];
            bool done=false;
            if(l->pending[0]==27) done=vt(l);
            else {
                int size=scalar(l->pending,l->length);
                if(size>0) { text(l,l->pending,l->length,1);done=true; }
                else if(size<0) { emit(l,K_UNKNOWN,"unknown",l->pending,l->length,false);done=true; }
            }
            if(!done && l->length==sizeof l->pending) { emit(l,K_UNKNOWN,"unknown",l->pending,l->length,false);done=true; }
            if(done) { l->length=0;l->discard=false; }
            continue;
        }
        if(b[p]==27) { l->started=now;l->pending[0]=b[p++];l->length=1;continue; }
        if(b[p]==13) { text(l,b+p,1,1);p++;continue; }
        size_t start=p,chars=0;
        while(p<n && b[p]!=27 && b[p]!=13) {
            int size=scalar(b+p,n-p);if(size<=0) break;
            p+=(size_t)size;chars++;
        }
        if(p>start) { text(l,b+start,p-start,chars);continue; }
        int size=scalar(b+p,n-p);
        if(size<0) { emit(l,K_UNKNOWN,"unknown",b+p,1,false);p++; }
        else { l->started=now;l->length=n-p;memcpy(l->pending,b+p,l->length);p=n; }
    }
}
