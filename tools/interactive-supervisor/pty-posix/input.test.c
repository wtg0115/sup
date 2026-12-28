#include "relay.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
typedef struct { unsigned char bytes[8192]; size_t length, count[K_COUNT], drops; bool enter; char shape[32]; } Seen;
static void note(void *ctx,InputKind kind,const char *shape,const unsigned char *b,size_t n,bool dropped,bool enter) {
    Seen *s=ctx; s->count[kind]++; s->enter=enter; snprintf(s->shape,sizeof s->shape,"%s",shape);
    if(dropped) { s->drops++; return; }
    assert(s->length+n<=sizeof s->bytes); memcpy(s->bytes+s->length,b,n); s->length+=n;
}
static void probe(const char *text,InputKind kind,const char *shape) {
    Seen s={0}; InputLexer l; input_init(&l,note,&s);
    input_feed(&l,(const unsigned char *)text,strlen(text),0);
    assert(!l.length && s.count[kind]==1 && !strcmp(s.shape,shape));
    assert(s.length==strlen(text) && !memcmp(s.bytes,text,s.length));
}
int main(void) {
    probe("a",K_KEYBOARD,"char"); probe("abc",K_KEYBOARD,"text:3"); probe("한",K_KEYBOARD,"char");
    probe("\b",K_KEYBOARD,"backspace"); probe("\177",K_KEYBOARD,"backspace"); probe("\t",K_KEYBOARD,"tab");
    puts("T120 input shapes passed");
    Seen s={0}; InputLexer l; input_init(&l,note,&s);
    input_feed(&l,(const unsigned char *)"a\r",2,0); assert(s.count[K_KEYBOARD]==2 && s.enter);
    probe("\033[13;2u",K_KEYBOARD,"csi:u"); puts("T121 plain enter token passed");
    memset(&s,0,sizeof s); input_init(&l,note,&s); input_feed(&l,(const unsigned char *)"\033",1,0);
    input_flush(&l,149); assert(l.length==1 && s.length==0); input_flush(&l,150);
    assert(!l.length && s.length==1 && s.count[K_KEYBOARD]==1 && !strcmp(s.shape,"esc"));
    memset(&s,0,sizeof s); input_init(&l,note,&s); input_feed(&l,(const unsigned char *)"\033[",2,0);
    input_flush(&l,150); assert(!l.length && s.count[K_UNKNOWN]==1 && s.length==2);
    puts("T122 pending deadline passed");
    probe("\033[A",K_KEYBOARD,"csi:A"); probe("\033[1;5A",K_KEYBOARD,"csi:A");
    probe("\033[15~",K_KEYBOARD,"csi:~"); probe("\033OP",K_KEYBOARD,"ss3"); probe("\033x",K_KEYBOARD,"esc");
    puts("T123 keyboard VT passed");
    const unsigned codes[]={35,32,0,64,81,192};
    const InputKind kinds[]={K_MOUSE_MOVE,K_MOUSE_MOVE,K_MOUSE_CLICK,K_MOUSE_WHEEL,K_MOUSE_WHEEL,K_MOUSE_CLICK};
    for(size_t i=0;i<6;i++) { char text[64]; snprintf(text,sizeof text,"\033[<%u;20;30M",codes[i]); probe(text,kinds[i],"mouse"); }
    probe("\033[MC\310\226",K_MOUSE_MOVE,"mouse"); probe("\033[M \310\226",K_MOUSE_CLICK,"mouse");
    puts("T124 mouse variants passed");
    probe("\033[I",K_FOCUS,"focus"); probe("\033[O",K_FOCUS,"focus"); puts("T125 focus passed");
    const char *replies[]={"\033[12;40R","\033[?61;6c","\033[0n","\033[?997;1n","\033[?5u","\033[?2026;2$y"};
    for(size_t i=0;i<6;i++) probe(replies[i],K_REPLY,"reply");
    puts("T126 reply grammar passed");
    const char *osc[]={"\033]4;1;color\a","\033]10;color\a","\033]11;color\a","\033]12;color\a",
        "\033]4;1;color\033\\","\033]10;color\033\\","\033]11;color\033\\","\033]12;color\033\\","\033P>|version\033\\"};
    for(size_t i=0;i<9;i++) probe(osc[i],K_REPLY,"reply");
    const char *dcs_bel="\033Pa\ab\033\\";probe(dcs_bel,K_REPLY,"reply");
    for(unsigned blocked=0;blocked<2;blocked++) {
        memset(&s,0,sizeof s);input_init(&l,note,&s);input_ownership(&l,blocked!=0);
        input_feed(&l,(const unsigned char *)dcs_bel,5,0);
        assert(l.length==5 && !s.length && !s.count[K_REPLY] && !s.drops);
        input_feed(&l,(const unsigned char *)dcs_bel+5,2,1);
        assert(!l.length && s.count[K_REPLY]==1 && !s.count[K_UNKNOWN] && !s.drops && s.length==7 && !memcmp(s.bytes,dcs_bel,7));
    }
    puts("R6 DCS BEL body waits for ST and preserves locked reply bytes passed");
    puts("T127 OSC/DCS whitelist passed");
    const char *split[]={"\033[12;40R","\033[200~","\033[<0;20;30M","한"};
    for(size_t i=0;i<4;i++) for(size_t cut=1;cut<strlen(split[i]);cut++) {
        memset(&s,0,sizeof s);input_init(&l,note,&s);
        input_feed(&l,(const unsigned char *)split[i],cut,0);assert(s.length==0 && l.length>0);
        input_feed(&l,(const unsigned char *)split[i]+cut,strlen(split[i])-cut,1);
        assert(!l.length && s.length==strlen(split[i]) && !memcmp(s.bytes,split[i],s.length));
    }
    puts("T128 split token boundaries passed");
    unsigned char big[256]; memset(big,'1',sizeof big);big[0]=27;big[1]='[';
    memset(&s,0,sizeof s);input_init(&l,note,&s);input_feed(&l,big,sizeof big,0);
    assert(!l.length && s.count[K_UNKNOWN]==1 && s.length==256);
    probe("\033[999999999999999999999999999999R",K_UNKNOWN,"unknown");
    probe("\xff",K_UNKNOWN,"unknown"); puts("T129 invalid tokens passed");
    probe("\033[65;30;97;1;0;1_",K_KEYBOARD,"csi:_"); puts("T130 Win32-like CSI passed");
    /* Cross-ownership token tails never reappear after release. */
    const char *tails[]={"\033[A","한"};
    for(size_t i=0;i<2;i++) {
        memset(&s,0,sizeof s);input_init(&l,note,&s);input_ownership(&l,true);
        input_feed(&l,(const unsigned char *)tails[i],1,0);input_ownership(&l,false);
        input_feed(&l,(const unsigned char *)tails[i]+1,strlen(tails[i])-1,1);
        assert(!l.length && !s.length && s.drops==1 && s.count[K_UNKNOWN]==1);
        input_feed(&l,(const unsigned char *)"x",1,2);assert(s.length==1 && s.bytes[0]=='x');
    }
    memset(&s,0,sizeof s);input_init(&l,note,&s);input_ownership(&l,true);
    const char *mixed="\033[12;40R\033[I\033[Ox";
    input_feed(&l,(const unsigned char *)mixed,strlen(mixed),0);
    assert(s.count[K_REPLY]==1 && s.count[K_FOCUS]==2 && s.drops==1);
    puts("T028/T027 lexer probes passed");
    return 0;
}
