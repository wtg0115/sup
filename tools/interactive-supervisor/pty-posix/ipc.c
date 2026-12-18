#include "relay.h"
#include <errno.h>
#include <fcntl.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

static bool descriptor(int fd) {
    int flags=fcntl(fd,F_GETFL),closed=fcntl(fd,F_GETFD);
    return flags>=0 && closed>=0 && fcntl(fd,F_SETFL,flags|O_NONBLOCK)==0 && fcntl(fd,F_SETFD,closed|FD_CLOEXEC)==0;
}
static void client_close(Ipc *ipc) {
    if(ipc->client>=0) close(ipc->client);
    ipc->client=-1;memset(ipc->bytes,0,sizeof ipc->bytes);ipc->length=0;ipc->deadline=0;
}
void ipc_init(Ipc *ipc) {
    memset(ipc,0,sizeof *ipc);ipc->listener=ipc->client=ipc->directory=-1;
}
void ipc_close(Ipc *ipc) {
    client_close(ipc);
    if(ipc->listener>=0) close(ipc->listener);
    ipc->listener=-1;
    if(ipc->directory>=0) {
        struct stat current;
        if(ipc->inode && fstatat(ipc->directory,ipc->name,&current,AT_SYMLINK_NOFOLLOW)==0 && S_ISSOCK(current.st_mode) && current.st_dev==ipc->device && current.st_ino==ipc->inode)
            unlinkat(ipc->directory,ipc->name,0);
        close(ipc->directory);
    }
    ipc->directory=-1;ipc->inode=0;
}
void ipc_stop(Ipc *ipc) {
    /* A writer may still send its one final refusal on the accepted connection. */
    int client=ipc->client;ipc->client=-1;ipc_close(ipc);ipc->client=client;
}
bool ipc_open(Ipc *ipc,const char *path) {
    struct sockaddr_un address;memset(&address,0,sizeof address);address.sun_family=AF_UNIX;
    if(!path || path[0]!='/' || strlen(path)>=sizeof address.sun_path) return false;
    const char *slash=strrchr(path,'/');
    if(!slash || slash==path || !slash[1] || strlen(slash+1)>=sizeof ipc->name || !strcmp(slash+1,".") || !strcmp(slash+1,"..")) return false;
    char *parent=strndup(path,(size_t)(slash-path));if(!parent) return false;
    ipc->directory=control_directory(parent,true);
    struct stat before,anchored,entry;
    bool valid=ipc->directory>=0 && fstat(ipc->directory,&anchored)==0 && lstat(parent,&before)==0 &&
        S_ISDIR(before.st_mode) && before.st_dev==anchored.st_dev && before.st_ino==anchored.st_ino;
    if(!valid) { free(parent);ipc_close(ipc);return false; }
    snprintf(ipc->name,sizeof ipc->name,"%s",slash+1);
    if(fstatat(ipc->directory,ipc->name,&entry,AT_SYMLINK_NOFOLLOW)==0 || errno!=ENOENT) goto failed;
    ipc->listener=socket(AF_UNIX,SOCK_STREAM,0);
    if(ipc->listener<0 || !descriptor(ipc->listener)) goto failed;
#if defined(__APPLE__)
    int no_sigpipe=1;
    if(setsockopt(ipc->listener,SOL_SOCKET,SO_NOSIGPIPE,&no_sigpipe,sizeof no_sigpipe)<0) goto failed;
#endif
    memcpy(address.sun_path,path,strlen(path)+1);
    mode_t mask=umask(077);int bound=bind(ipc->listener,(struct sockaddr *)&address,sizeof address);umask(mask);
    if(bound<0) goto failed;
    if(fstatat(ipc->directory,ipc->name,&entry,AT_SYMLINK_NOFOLLOW)<0 || !S_ISSOCK(entry.st_mode) || entry.st_uid!=geteuid()) goto failed;
    ipc->device=entry.st_dev;ipc->inode=entry.st_ino;
    if(lstat(parent,&before)<0 || !S_ISDIR(before.st_mode) || before.st_dev!=anchored.st_dev || before.st_ino!=anchored.st_ino ||
        fchmodat(ipc->directory,ipc->name,0600,0)<0 || listen(ipc->listener,1)<0) goto failed;
    free(parent);return true;
failed:
    free(parent);ipc_close(ipc);return false;
}
Json *ipc_read(Ipc *ipc,uint64_t mono,bool (*peer_check)(int)) {
    if(ipc->listener<0) return NULL;
    if(ipc->client<0) {
        ipc->client=accept(ipc->listener,NULL,NULL);
        if(ipc->client<0) {
            if(errno!=EAGAIN && errno!=EWOULDBLOCK && errno!=EINTR) ipc->failed=true;
            return NULL;
        }
        if(!descriptor(ipc->client) || !peer_check || !peer_check(ipc->client)) { client_close(ipc);return NULL; }
        ipc->deadline=mono+1500;
    }
    if(mono>=ipc->deadline) { client_close(ipc);return NULL; }
    bool eof=false;
    while(ipc->length<sizeof ipc->bytes) {
        ssize_t count=recv(ipc->client,ipc->bytes+ipc->length,sizeof ipc->bytes-ipc->length,0);
        if(count>0) ipc->length+=(size_t)count;
        else if(count==0) { eof=true;break; }
        else if(errno==EINTR) continue;
        else if(errno==EAGAIN || errno==EWOULDBLOCK) break;
        else { client_close(ipc);return NULL; }
    }
    unsigned char *lf=memchr(ipc->bytes,'\n',ipc->length);
    if(!lf) { if(eof || ipc->length>JSON_LIMIT) client_close(ipc);return NULL; }
    size_t length=(size_t)(lf-ipc->bytes);
    if(length+1!=ipc->length || length>JSON_LIMIT) { client_close(ipc);return NULL; }
    if(ipc->length==sizeof ipc->bytes) {
        unsigned char extra;ssize_t count;
        do { count=recv(ipc->client,&extra,1,MSG_PEEK); } while(count<0 && errno==EINTR);
        if(count>0 || (count<0 && errno!=EAGAIN && errno!=EWOULDBLOCK)) { client_close(ipc);return NULL; }
    }
    Json *request=json_parse(ipc->bytes,length);
    memset(ipc->bytes,0,sizeof ipc->bytes);ipc->length=0;
    if(!request) client_close(ipc);
    return request;
}
void ipc_reply(Ipc *ipc,bool accepted,uint64_t epoch,const char *paste_id,const Json *request,bool uncertain) {
    /* json_emit also escapes arbitrary valid IDs; never interpolate payload text. */
    char wire[256];int count=snprintf(wire,sizeof wire,"{\"accepted\":%s,\"reason\":\"%s\",\"input_epoch\":%llu,\"paste_id\":null,\"id\":null,\"nonce\":null}",
        accepted?"true":"false",accepted?"remote-written":uncertain?"write-uncertain":"refused",(unsigned long long)epoch);
    Json *value=count>0 && (size_t)count<sizeof wire?json_parse((unsigned char *)wire,(size_t)count):NULL;
    if(value && paste_id) {
        Json *paste=(Json *)json_get(value,"paste_id");paste->kind=J_STRING;paste->string=strdup(paste_id);
        if(paste->string) paste->length=strlen(paste_id);else { json_free(value);value=NULL; }
    }
    const char *names[]={"id","nonce"};
    for(size_t i=0;value && i<2;i++) {
        const Json *source=json_get(request,names[i]);
        if(source && source->kind==J_STRING && source->length<=128) {
            Json *target=(Json *)json_get(value,names[i]);target->kind=J_STRING;target->string=strdup(source->string);
            if(target->string) target->length=strlen(source->string);else { json_free(value);value=NULL; }
        }
    }
    size_t length=0;unsigned char *bytes=value?json_emit(value,&length):NULL;
    if(bytes && length<JSON_LIMIT) {
        unsigned char *line=malloc(length+1);
        if(line) { memcpy(line,bytes,length);line[length]='\n';
#if defined(__APPLE__)
            ssize_t ignored=send(ipc->client,line,length+1,0);
#else
            ssize_t ignored=send(ipc->client,line,length+1,MSG_NOSIGNAL);
#endif
            (void)ignored;memset(line,0,length+1);free(line);
        }
    }
    free(bytes);json_free(value);client_close(ipc);
}
