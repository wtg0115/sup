#include "relay.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

enum { M_TEXT, M_ESCAPE, M_CSI, M_STRING, M_STRING_ESCAPE, M_CSI_IGNORE };
static bool decimal(const unsigned char *bytes,size_t length,size_t *position,uint64_t *value) {
    size_t start=*position;*value=0;
    while(*position<length && bytes[*position]>='0' && bytes[*position]<='9') {
        unsigned digit=bytes[(*position)++]-'0';
        if(*value>(SAFE_INTEGER-digit)/10) return false;
        *value=*value*10+digit;
    }
    return *position>start;
}
static void alt_mode(ModeTracker *t,unsigned mode,bool enable) {
    if(mode!=47 && mode!=1047 && mode!=1049) return;
    size_t i=0;while(i<t->alt_count && t->alt_modes[i]!=mode) i++;
    if(enable && i==t->alt_count) t->alt_modes[t->alt_count++]=mode;
    if(!enable && i<t->alt_count) {
        for(size_t j=i+1;j<t->alt_count;j++) t->alt_modes[j-1]=t->alt_modes[j];
        t->alt_count--;
    }
    t->alternate=enable;
}
static void csi(ModeTracker *t) {
    const unsigned char *bytes=t->sequence;size_t length=t->sequence_length;
    if(!length) return;
    unsigned char final=bytes[--length];
    if(length && bytes[0]=='?' && (final=='h' || final=='l')) {
        uint64_t modes[128];size_t count=0,p=1;
        while(p<length) {
            if(count==128 || !decimal(bytes,length,&p,&modes[count++])) { t->unknown=true;return; }
            if(p==length) break;
            if(bytes[p++]!=';' || p==length) { t->unknown=true;return; }
        }
        for(size_t i=0;i<count;i++) if(modes[i]==47 || modes[i]==1047 || modes[i]==1049) alt_mode(t,(unsigned)modes[i],final=='h');
        return;
    }
    if(final!='u' || !length || (bytes[0]!='>' && bytes[0]!='<' && bytes[0]!='=')) return;
    unsigned screen=t->alternate?1:0;size_t p=1;uint64_t value=1;
    if(p<length) {
        if(!decimal(bytes,length,&p,&value)) { t->unknown=true;return; }
    } else if(bytes[0]!='<') { t->unknown=true;return; }
    if(bytes[0]=='=') {
        if(p<length) {
            uint64_t mode;
            if(bytes[p++]!=';' || !decimal(bytes,length,&p,&mode)) { t->unknown=true;return; }
        }
        if(p!=length) { t->unknown=true;return; }
        /* 11-17 user decision: a direct setting touches this screen even
         * without a push. It never authorizes a pop of an existing entry. */
        t->kitty_set[screen]=true;return;
    }
    if(p!=length) { t->unknown=true;return; }
    if(bytes[0]=='>') {
        if(t->kitty_depth[screen]==65536) { t->fault=true;return; }
        t->kitty_depth[screen]++;
    } else t->kitty_depth[screen]=value>=t->kitty_depth[screen]?0:t->kitty_depth[screen]-(uint32_t)value;
}
void mode_track(ModeTracker *t,const unsigned char *bytes,size_t length) {
    for(size_t i=0;i<length;i++) {
        unsigned char c=bytes[i];
        switch(t->parser) {
        case M_TEXT:if(c==27) t->parser=M_ESCAPE;break;
        case M_ESCAPE:
            if(c=='[') { t->sequence_length=0;t->parser=M_CSI; }
            else if(c==']' || c=='P' || c=='_' || c=='^' || c=='X') { t->osc=c==']';t->parser=M_STRING; }
            else if(c!=27) t->parser=M_TEXT;
            break;
        case M_CSI:
            if(c==27) { t->unknown=true;t->parser=M_ESCAPE;break; }
            if(c==24 || c==26) { t->unknown=true;t->parser=M_TEXT;break; }
            if(t->sequence_length==sizeof t->sequence) { t->unknown=true;t->parser=M_CSI_IGNORE; }
            else t->sequence[t->sequence_length++]=c;
            if(c>=0x40 && c<=0x7e) {
                if(t->parser==M_CSI) csi(t);
                t->parser=M_TEXT;
            }
            break;
        case M_CSI_IGNORE:
            if(c==27) t->parser=M_ESCAPE;
            else if(c>=0x40 && c<=0x7e) t->parser=M_TEXT;
            break;
        case M_STRING:
            if(c==27) t->parser=M_STRING_ESCAPE;
            else if((t->osc && c==7) || c==24 || c==26) t->parser=M_TEXT;
            break;
        case M_STRING_ESCAPE:
            if(c=='\\' || (t->osc && c==7)) t->parser=M_TEXT;
            else if(c!=27) t->parser=M_STRING;
            break;
        default:t->unknown=true;t->parser=M_TEXT;break;
        }
    }
}
typedef struct { unsigned char *bytes;size_t length,capacity; } Reset;
static bool add(Reset *r,const char *text) {
    size_t length=strlen(text);if(length>r->capacity-r->length) return false;
    memcpy(r->bytes+r->length,text,length);r->length+=length;return true;
}
static bool kitty(Reset *r,const ModeTracker *t,unsigned screen) {
    uint32_t depth=t->kitty_depth[screen];
    if(depth) {
        char pop[32];int count=snprintf(pop,sizeof pop,"\033[<%uu",depth);
        if(count<0 || (size_t)count>=sizeof pop || !add(r,pop)) return false;
    }
    return !(depth || t->kitty_set[screen]) || add(r,"\033[=0u");
}
bool mode_cleanup(const ModeTracker *t,unsigned char *bytes,size_t capacity,size_t *length) {
    if(!length) return false;
    *length=0;if(!t || !bytes) return false;
    Reset r={bytes,0,capacity};
    if(!add(&r,"\033[?2026l\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?1015l\033[?1004l\033[?2004l\033[?9001l")) return false;
    if(!kitty(&r,t,t->alternate?1:0) || !add(&r,"\033[?1l\033>\033[0m\033[?25h")) return false;
    for(size_t i=t->alt_count;i>0;i--) {
        char off[32];int count=snprintf(off,sizeof off,"\033[?%ul",t->alt_modes[i-1]);
        if(count<0 || (size_t)count>=sizeof off || !add(&r,off)) return false;
    }
    if(t->alt_count) {
        if(t->alternate && !kitty(&r,t,0)) return false;
        if(!add(&r,"\033[0m\033[?25h")) return false;
    }
    *length=r.length;return true;
}

void capture_close(Capture *c) {
    if(c->ansi>=0) close(c->ansi);
    if(c->order>=0) close(c->order);
    if(c->directory>=0) close(c->directory);
    c->ansi=c->order=c->directory=-1;
}
bool capture_open(Capture *c,int directory) {
    memset(c,0,sizeof *c);c->ansi=c->order=c->directory=-1;
    c->directory=fcntl(directory,F_DUPFD_CLOEXEC,3);
    if(c->directory<0) return false;
    c->ansi=openat(directory,"output.ansi",O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);
    if(c->ansi<0) { capture_close(c);return false; }
    c->order=openat(directory,"output-order.ndjson",O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);
    if(c->order<0) { capture_close(c);return false; }
    return true;
}
static bool capture_file(int dir,int fd,const char *name,uint64_t length) {
    struct stat opened,current;
    return fstat(fd,&opened)==0 && fstatat(dir,name,&current,AT_SYMLINK_NOFOLLOW)==0 &&
        S_ISREG(opened.st_mode) && S_ISREG(current.st_mode) && opened.st_uid==geteuid() &&
        current.st_dev==opened.st_dev && current.st_ino==opened.st_ino && opened.st_size>=0 &&
        (uint64_t)opened.st_size==length && current.st_size==opened.st_size;
}
bool capture_current(const Capture *c) {
    return capture_file(c->directory,c->ansi,"output.ansi",c->end) &&
        capture_file(c->directory,c->order,"output-order.ndjson",c->order_end);
}
static bool append_file(int fd,const unsigned char *bytes,size_t length,ssize_t (*write_fn)(int,const void *,size_t)) {
    size_t written=0;
    while(written<length) {
        ssize_t count=write_fn(fd,bytes+written,length-written);
        if(count>0) written+=(size_t)count;
        else if(count<0 && errno==EINTR) continue;
        else return false;
    }
    return true;
}
bool capture_chunk(Capture *c,const unsigned char *bytes,size_t length,uint64_t epoch,
    unsigned rows,unsigned cols,uint64_t wall,uint64_t mono,uint64_t last_input_mono) {
    return capture_chunk_with(c,bytes,length,epoch,rows,cols,wall,mono,last_input_mono,write);
}
bool capture_chunk_with(Capture *c,const unsigned char *bytes,size_t length,uint64_t epoch,
    unsigned rows,unsigned cols,uint64_t wall,uint64_t mono,uint64_t last_input_mono,ssize_t (*write_fn)(int,const void *,size_t)) {
    if(!write_fn || !length || length>8192 || !bytes || epoch>SAFE_INTEGER || wall>SAFE_INTEGER ||
        rows<1 || rows>65535 || cols<1 || cols>65535 || c->end>SAFE_INTEGER-length) return false;
    if(!capture_file(c->directory,c->ansi,"output.ansi",c->end) || !capture_file(c->directory,c->order,"output-order.ndjson",c->order_end)) return false;
    uint64_t end=c->end+length;
    char order[256];int count=snprintf(order,sizeof order,"{\"end\":%llu,\"epoch\":%llu,\"rows\":%u,\"cols\":%u}\n",
        (unsigned long long)end,(unsigned long long)epoch,rows,cols);
    if(count<0 || (size_t)count>=sizeof order || c->order_end>SAFE_INTEGER-(unsigned)count) return false;
    /* Unbuffered writes preserve ansi -> order ordering. On either failure the
     * caller enters CONTROL_FAULT; an already appended prefix is never erased. */
    if(!append_file(c->ansi,bytes,length,write_fn)) return false;
    c->end=end;
    if(!append_file(c->order,(const unsigned char *)order,(size_t)count,write_fn)) return false;
    c->order_end+=(unsigned)count;c->last_output_at=wall;
    if(length>=256 && mono>last_input_mono && mono-last_input_mono>1000) c->last_big_output_at=wall;
    return true;
}
bool queue_add(Queue *q,const unsigned char *bytes,size_t length) {
    if(!q || !q->bytes || !q->capacity || q->length>q->capacity || q->head>=q->capacity || length>q->capacity-q->length || (!bytes && length)) return false;
    if(!length) return true;
    size_t tail=(q->head+q->length)%q->capacity,first=q->capacity-tail;
    if(first>length) first=length;
    memcpy(q->bytes+tail,bytes,first);memcpy(q->bytes,bytes+first,length-first);q->length+=length;return true;
}
bool queue_flush(Queue *q,int fd) { return queue_flush_with(q,fd,write); }
bool queue_flush_with(Queue *q,int fd,ssize_t (*write_fn)(int,const void *,size_t)) {
    if(!q || !q->bytes || !q->capacity || q->length>q->capacity || q->head>=q->capacity || !write_fn) return false;
    if(!q->length) return true;
    size_t length=q->capacity-q->head;if(length>q->length) length=q->length;
    ssize_t count=write_fn(fd,q->bytes+q->head,length);
    if(count>0 && (size_t)count<=length) { q->head=(q->head+(size_t)count)%q->capacity;q->length-=(size_t)count;return true; }
    return count<0 && (errno==EINTR || errno==EAGAIN || errno==EWOULDBLOCK);
}
