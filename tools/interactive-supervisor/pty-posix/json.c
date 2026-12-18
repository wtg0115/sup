#include "relay.h"
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct { const unsigned char *p, *end; } Parser;
void json_free(Json *j) {
    while (j) { Json *next=j->next; json_free(j->child); free(j->key); free(j->string); free(j); j=next; }
}
const Json *json_get(const Json *j, const char *key) {
    if (!j || j->kind!=J_OBJECT) return NULL;
    for (j=j->child;j;j=j->next) if (!strcmp(j->key,key)) return j;
    return NULL;
}
static void space(Parser *p) {
    while(p->p<p->end && (*p->p==' ' || *p->p=='\t' || *p->p=='\r' || *p->p=='\n')) p->p++;
}
static int hex(unsigned char c) {
    if(c>='0' && c<='9') return c-'0';
    if(c>='a' && c<='f') return c-'a'+10;
    if(c>='A' && c<='F') return c-'A'+10;
    return -1;
}
static bool u16(Parser *p, uint32_t *v) {
    *v=0;
    for(int i=0;i<4;i++) {
        if(p->p==p->end) return false;
        int h=hex(*p->p++); if(h<0) return false; *v=(*v<<4)|(unsigned)h;
    }
    return true;
}
static size_t encode(char *s,uint32_t c) {
    if(c<128) { s[0]=(char)c; return 1; }
    if(c<2048) { s[0]=(char)(192|(c>>6)); s[1]=(char)(128|(c&63)); return 2; }
    if(c<65536) { s[0]=(char)(224|(c>>12)); s[1]=(char)(128|((c>>6)&63)); s[2]=(char)(128|(c&63)); return 3; }
    s[0]=(char)(240|(c>>18)); s[1]=(char)(128|((c>>12)&63)); s[2]=(char)(128|((c>>6)&63)); s[3]=(char)(128|(c&63)); return 4;
}
static bool string(Parser *p,char **result,size_t *length) {
    if(p->p==p->end || *p->p++!='"') return false;
    char *out=malloc((size_t)(p->end-p->p)+1); if(!out) return false;
    size_t n=0;
    while(p->p<p->end) {
        unsigned char c=*p->p++;
        if(c=='"') {
            out[n]=0;char *tight=realloc(out,n+1);if(tight) out=tight;
            *result=out; *length=n; return true;
        }
        if(c<32) break;
        if(c=='\\') {
            if(p->p==p->end) break;
            c=*p->p++;
            const char *esc="\"\\/bfnrt", *found=strchr(esc,c);
            if(c && found) { out[n++]="\"\\/\b\f\n\r\t"[found-esc]; continue; }
            if(c!='u') break;
            uint32_t v,w;
            if(!u16(p,&v) || !v) break;
            if(v>=0xd800 && v<=0xdbff) {
                if(p->end-p->p<2 || p->p[0]!='\\' || p->p[1]!='u') break;
                p->p+=2;
                if(!u16(p,&w) || w<0xdc00 || w>0xdfff) break;
                v=0x10000+((v-0xd800)<<10)+(w-0xdc00);
            } else if(v>=0xdc00 && v<=0xdfff) break;
            n+=encode(out+n,v); continue;
        }
        if(c<128) { out[n++]=(char)c; continue; }
        unsigned count; uint32_t v,min;
        if(c>=0xc2 && c<=0xdf) { count=1;v=c&31;min=128; }
        else if(c>=0xe0 && c<=0xef) { count=2;v=c&15;min=2048; }
        else if(c>=0xf0 && c<=0xf4) { count=3;v=c&7;min=65536; }
        else break;
        if((size_t)(p->end-p->p)<count) break;
        bool ok=true; const unsigned char *start=p->p-1;
        for(unsigned i=0;i<count;i++) { unsigned b=*p->p++; if((b&192)!=128) ok=false; v=(v<<6)|(b&63); }
        if(!ok || v<min || v>0x10ffff || (v>=0xd800 && v<=0xdfff)) break;
        memcpy(out+n,start,count+1); n+=count+1;
    }
    free(out); return false;
}
static Json *value(Parser *p,unsigned depth) {
    space(p); if(p->p==p->end) return NULL;
    Json *j=calloc(1,sizeof *j); if(!j) return NULL;
    unsigned char c=*p->p;
    if(c=='{' || c=='[') {
        if(depth>=8) goto fail;
        bool object=c=='{'; j->kind=object?J_OBJECT:J_ARRAY; p->p++; space(p);
        unsigned char close=object?'}':']'; Json **tail=&j->child;
        if(p->p<p->end && *p->p==close) { p->p++; return j; }
        while(p->p<p->end) {
            char *key=NULL; size_t len=0;
            if(object) {
                if(j->length>=64 || !string(p,&key,&len)) goto fail;
                for(Json *a=j->child;a;a=a->next) if(!strcmp(a->key,key)) { free(key); goto fail; }
                space(p); if(p->p==p->end || *p->p++!=':') { free(key); goto fail; }
            }
            Json *child=value(p,depth+1); if(!child) { free(key); goto fail; }
            child->key=key; *tail=child; tail=&child->next; j->length++; space(p);
            if(p->p==p->end) goto fail;
            c=*p->p++; if(c==close) return j;
            if(c!=',') goto fail;
            space(p);
        }
        goto fail;
    }
    if(c=='"') { j->kind=J_STRING; if(!string(p,&j->string,&j->length)) goto fail; return j; }
    if(c>='0' && c<='9') {
        j->kind=J_NUMBER;
        do { unsigned digit=*p->p++-'0'; if(j->number>(SAFE_INTEGER-digit)/10) goto fail;
            j->number=j->number*10+digit;
            if(c=='0') break;
        } while(p->p<p->end && *p->p>='0' && *p->p<='9');
        return j;
    }
    const char *word=c=='t'?"true":c=='f'?"false":c=='n'?"null":"";
    size_t n=strlen(word);
    if(!n || (size_t)(p->end-p->p)<n || memcmp(p->p,word,n)) goto fail;
    p->p+=n; j->kind=c=='n'?J_NULL:J_BOOL; j->boolean=c=='t'; return j;
fail: json_free(j); return NULL;
}
Json *json_parse(const unsigned char *bytes,size_t length) {
    if(!bytes || !length || length>JSON_LIMIT) return NULL;
    Parser p={bytes,bytes+length}; Json *j=value(&p,0); space(&p);
    if(p.p!=p.end) { json_free(j); return NULL; } return j;
}
bool json_equal(const Json *a,const Json *b) {
    if(!a || !b || a->kind!=b->kind || a->length!=b->length) return false;
    switch(a->kind) {
    case J_NULL:return true;
    case J_BOOL:return a->boolean==b->boolean;
    case J_NUMBER:return a->number==b->number;
    case J_STRING:return !memcmp(a->string,b->string,a->length);
    case J_ARRAY: {
        const Json *x=a->child,*y=b->child;
        for(;x && y;x=x->next,y=y->next) if(!json_equal(x,y)) return false;
        return !x && !y;
    }
    case J_OBJECT:
        for(const Json *x=a->child;x;x=x->next) if(!json_equal(x,json_get(b,x->key))) return false;
        return true;
    }
    return false;
}

typedef struct { unsigned char *bytes;size_t length; } Emitter;
static bool append(Emitter *e,const void *bytes,size_t length) {
    if(length>JSON_LIMIT-e->length) return false;
    memcpy(e->bytes+e->length,bytes,length);e->length+=length;return true;
}
static bool quote(Emitter *e,const char *text,size_t length) {
    if(!append(e,"\"",1)) return false;
    for(size_t i=0;i<length;i++) {
        unsigned char c=(unsigned char)text[i];
        if(c=='"' || c=='\\') { unsigned char pair[2]={'\\',c};if(!append(e,pair,2)) return false; }
        else if(c<32) { char escape[7];snprintf(escape,sizeof escape,"\\u%04x",c);if(!append(e,escape,6)) return false; }
        else if(!append(e,&c,1)) return false;
    }
    return append(e,"\"",1);
}
static bool emit_value(Emitter *e,const Json *j,unsigned depth) {
    if(!j || depth>8) return false;
    switch(j->kind) {
    case J_NULL:return append(e,"null",4);
    case J_BOOL:return append(e,j->boolean?"true":"false",j->boolean?4:5);
    case J_NUMBER: {
        if(j->number>SAFE_INTEGER) return false;
        char number[32];int length=snprintf(number,sizeof number,"%llu",(unsigned long long)j->number);
        return length>0 && append(e,number,(size_t)length);
    }
    case J_STRING:return j->string && quote(e,j->string,j->length);
    case J_ARRAY:case J_OBJECT: {
        bool object=j->kind==J_OBJECT;
        if(depth==8 || !append(e,object?"{":"[",1)) return false;
        bool first=true;
        for(const Json *c=j->child;c;c=c->next) {
            if(!first && !append(e,",",1)) return false;
            first=false;
            if(object && (!c->key || !quote(e,c->key,strlen(c->key)) || !append(e,":",1))) return false;
            if(!emit_value(e,c,depth+1)) return false;
        }
        return append(e,object?"}":"]",1);
    }
    }
    return false;
}
unsigned char *json_emit(const Json *j,size_t *length) {
    if(!length) return NULL;
    *length=0;Emitter e={.bytes=malloc(JSON_LIMIT+1),.length=0};
    if(!e.bytes) return NULL;
    if(!emit_value(&e,j,0)) { free(e.bytes);return NULL; }
    /* Validate caller-built strings/keys as well; never return partial JSON. */
    Json *check=json_parse(e.bytes,e.length);
    if(!check) { free(e.bytes);return NULL; }
    json_free(check);e.bytes[e.length]=0;*length=e.length;return e.bytes;
}

/* Compact closed schemas: field:type, ? marks optional. Nested objects are
 * validated with their own closed schema; metadata never becomes a key plan. */
static const char *const specs[]={
 [S_LAUNCH]="executable:p args:a cwd:p nonce:i control:c lock_id?:i lock_until?:n remote_control?:r away_deny?:d",
 [S_CONTROL]="exit_text:s ps_text:s enter_delay_ms:n enter_key:b clear_home:b clear_erase:b",
 [S_REMOTE_CONFIG]="pipe:i state_file:p away_file:p manager_pid:P approval_profile:q approval_verified:t",
 [S_AWAY_CONFIG]="away_file:p hook_calls_file:p",
 [S_LOCK]="id:i nonce:i until?:n release?:t",
 [S_EXIT]="id:i nonce:i pid:P type:s expect_input_epoch:n expires_at:n line_seen_empty?:t",
 [S_PS]="id:i nonce:i pid:P lock_id:i expect_input_epoch:n expires_at:n line_seen_empty:t",
 [S_CLEAR]="id:i nonce:i lock_id:i backspaces:n",
 [S_CONFIRM]="id:i nonce:i pid:P lock_id:i type:s screen_hash:h expect_input_epoch:n expect_output_at:n expect_output_bytes:n expires_at:n",
 [S_DENY]="id:i nonce:i pid:P type:s expect_input_epoch:n expect_output_at:n expect_output_bytes:n expires_at:n",
 [S_REMOTE_STATE]="valid:t online:t hash:H expires:N online_until:N",
 [S_AWAY]="on:t at?:z",
 [S_HOOK]="event:s at:z",
 [S_INPUT]="id:i nonce:i pid:P type:s session_hash:h normal_input:t expect_input_epoch:n expect_output_at:n expect_output_bytes:n expires_at:n text:x submit:t",
 [S_SUBMIT]="id:i nonce:i pid:P type:s session_hash:h normal_input:t expect_input_epoch:n expect_output_at:n expect_output_bytes:n expires_at:n paste_id:i",
 [S_POLICY]="id:i profile:s screen_hash:h session_hash:h generation:n pid:P input_epoch:n last_output_at:n outputBytes:n expires_at:n selected:n count:n step_up:t choices:C identity?:h view_hash?:h summary_complete?:t category?:s done?:t step_up_grace?:t",
 [S_CHOICE]="id:s index:n allow:t",
 [S_PROOF]="window_id:i decision_id:i phone_decision:t choice:s screen_hash:h session_hash:h step_up_done?:t profile?:s selected?:n count?:n step_up?:t step_up_grace?:t reason?:s generation?:n pid?:P expect_input_epoch?:n expect_output_at?:n expect_output_bytes?:n window_expires_at?:n classification?:s length?:n sha256?:h",
 [S_INTERRUPT]="id:i nonce:i pid:P type:s expect_input_epoch:n expect_output_bytes:n expires_at:n",
 [S_APPROVE]="id:i type:s nonce:i pid:P window_id:i decision_id:i profile:s screen_hash:h session_hash:h generation:n choice:s expect_input_epoch:n expect_output_at:n expect_output_bytes:n window_expires_at:n expires_at:n reason?:s selected?:n count?:n phone_decision?:t step_up?:t step_up_done?:t step_up_grace?:t classification?:s length?:n sha256?:h"
};
static bool hash(const Json *j) {
    if(j->kind!=J_STRING || j->length!=64) return false;
    for(size_t i=0;i<64;i++) if(!((j->string[i]>='0' && j->string[i]<='9') || (j->string[i]>='a' && j->string[i]<='f'))) return false;
    return true;
}
static bool iso(const Json *j) {
    if(j->kind!=J_STRING || (j->length!=20 && j->length!=24)) return false;
    const char *s=j->string;
    for(size_t i=0;i<j->length;i++) {
        char expected=i==4 || i==7?'-':i==10?'T':i==13 || i==16?':':i==j->length-1?'Z':i==19?'.':0;
        if(expected?s[i]!=expected:s[i]<'0' || s[i]>'9') return false;
    }
    unsigned month=(unsigned)(s[5]-'0')*10+(unsigned)(s[6]-'0');
    unsigned day=(unsigned)(s[8]-'0')*10+(unsigned)(s[9]-'0');
    return month>=1 && month<=12 && day>=1 && day<=31 && s[11]<='2' && (s[11]!='2' || s[12]<='3') && s[14]<='5' && s[17]<='5';
}
static bool typed(const Json *j,char type) {
    switch(type) {
    case 'n':return j->kind==J_NUMBER;
    case 'N':return j->kind==J_NULL || j->kind==J_NUMBER;
    case 'P':return j->kind==J_NUMBER && j->number>0 && j->number<=INT_MAX;
    case 'b':return j->kind==J_NUMBER && j->number<=255;
    case 't':return j->kind==J_BOOL;
    case 's':return j->kind==J_STRING;
    case 'z':return iso(j);
    case 'H':return j->kind==J_NULL || hash(j);
    case 'h':return hash(j);
    case 'q':return j->kind==J_NULL || (j->kind==J_STRING && (!strcmp(j->string,"command-confirm") || !strcmp(j->string,"numbered-confirm")));
    case 'p':return j->kind==J_STRING && j->length>0 && j->length<=4096 && j->string[0]=='/';
    case 'i':
        if(j->kind!=J_STRING || !j->length || j->length>128) return false;
        for(size_t i=0;i<j->length;i++) if((unsigned char)j->string[i]<32 || j->string[i]==127) return false;
        return true;
    case 'x':
        if(j->kind!=J_STRING || j->length>16384) return false;
        for(size_t i=0;i<j->length;i++) { unsigned char c=(unsigned char)j->string[i]; if((c<32 && c!=9 && c!=10) || c==127) return false; }
        return true;
    case 'a':
        if(j->kind!=J_ARRAY || j->length>256) return false;
        for(const Json *v=j->child;v;v=v->next) if(v->kind!=J_STRING || v->length>8192) return false;
        return true;
    case 'C':
        if(j->kind!=J_ARRAY || j->length>4) return false;
        for(const Json *v=j->child;v;v=v->next) if(!json_schema(v,S_CHOICE)) return false;
        return true;
    case 'c':return json_schema(j,S_CONTROL);
    case 'r':return json_schema(j,S_REMOTE_CONFIG);
    case 'd':return json_schema(j,S_AWAY_CONFIG);
    }
    return false;
}
static bool command(const Json *j) {
    if(j->length<2 || j->length>16 || j->string[0]!='/') return false;
    for(size_t i=1;i<j->length;i++) if(j->string[i]<'a' || j->string[i]>'z') return false;
    return true;
}
static uint64_t num(const Json *j,const char *key) { const Json *v=json_get(j,key); return v?v->number:0; }
static bool flag(const Json *j,const char *key) { const Json *v=json_get(j,key); return v && v->kind==J_BOOL && v->boolean; }
bool json_schema(const Json *j,Schema s) {
    if(!j || (unsigned)s>=sizeof specs/sizeof *specs) return false;
    if(s==S_POLICY && j->kind==J_NULL) return true;
    if(j->kind!=J_OBJECT) return false;
    const char *spec=specs[s]; size_t seen=0;
    for(const char *p=spec;*p;) {
        const char *start=p; while(*p && *p!=':' && *p!='?') p++;
        size_t n=(size_t)(p-start); bool optional=*p=='?'; if(optional) p++;
        p++; char type=*p++; if(*p==' ') p++;
        char key[64]; if(n>=sizeof key) return false; memcpy(key,start,n);key[n]=0;
        const Json *v=json_get(j,key);
        if(!v) { if(!optional) return false; }
        else { seen++; if(!typed(v,type)) return false; }
    }
    if(seen!=j->length) return false;
    switch(s) {
    case S_CONTROL:
        return command(json_get(j,"exit_text")) && command(json_get(j,"ps_text")) && num(j,"enter_delay_ms")>=50 && num(j,"enter_delay_ms")<=1000 && num(j,"enter_key")==13 && num(j,"clear_home")==5 && (num(j,"clear_erase")==8 || num(j,"clear_erase")==127);
    case S_LAUNCH:return (json_get(j,"lock_id")!=NULL)==(json_get(j,"lock_until")!=NULL);
    case S_REMOTE_CONFIG:return !flag(j,"approval_verified") || json_get(j,"approval_profile")->kind!=J_NULL;
    case S_LOCK:return flag(j,"release")?!json_get(j,"until"):json_get(j,"until")!=NULL;
    case S_REMOTE_STATE:
        return (!flag(j,"valid") || (hash(json_get(j,"hash")) && num(j,"expires")>0)) && (!flag(j,"online") || num(j,"online_until")>0);
    case S_INPUT:return !flag(j,"submit");
    default:return true;
    }
}
