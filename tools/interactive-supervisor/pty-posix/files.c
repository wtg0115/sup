#include "relay.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static bool name_ok(const char *name) {
    return name && *name && !strchr(name,'/') && strcmp(name,".") && strcmp(name,"..");
}
static struct timespec modified(const struct stat *st) {
#if defined(__APPLE__)
    return st->st_mtimespec;
#else
    return st->st_mtim;
#endif
}
static bool same_stat(const struct stat *a,const struct stat *b) {
    struct timespec x=modified(a),y=modified(b);
    return a->st_dev==b->st_dev && a->st_ino==b->st_ino && a->st_size==b->st_size && x.tv_sec==y.tv_sec && x.tv_nsec==y.tv_nsec;
}
int control_directory(const char *path,bool private_mode) {
    if(!path || path[0]!='/') return -1;
    int fd=open(path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
    if(fd<0) return -1;
    struct stat st;
    if(fstat(fd,&st)<0 || st.st_uid!=geteuid() || (st.st_mode&0022) || (private_mode && (st.st_mode&0777)!=0700)) { close(fd);return -1; }
    return fd;
}
void snapshot_free(Snapshot *s) { json_free(s->value);memset(s,0,sizeof *s); }
SnapshotResult read_json_snapshot(int directory,const char *name,Snapshot *s) {
    memset(s,0,sizeof *s);if(!name_ok(name)) return SNAP_INVALID;
    int fd=openat(directory,name,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK);
    if(fd<0) return errno==ENOENT?SNAP_ABSENT:SNAP_INVALID;
    struct stat before,after,current;unsigned char *bytes=NULL;Json *value=NULL;
    if(fstat(fd,&before)<0 || !S_ISREG(before.st_mode) || before.st_uid!=geteuid() || before.st_size<0 || before.st_size>JSON_LIMIT) goto invalid;
    size_t length=(size_t)before.st_size,got=0;bytes=malloc(length+1);if(!bytes) goto invalid;
    while(got<length+1) {
        ssize_t count=read(fd,bytes+got,length+1-got);
        if(count>0) got+=(size_t)count;
        else if(count==0) break;
        else if(errno!=EINTR) goto invalid;
    }
    if(got!=length || fstat(fd,&after)<0 || !same_stat(&before,&after)) goto invalid;
    if(fstatat(directory,name,&current,AT_SYMLINK_NOFOLLOW)<0 || !same_stat(&before,&current)) goto invalid;
    value=json_parse(bytes,length);
    if(!value) goto invalid;
    s->value=value;s->device=before.st_dev;s->inode=before.st_ino;s->size=before.st_size;s->modified=modified(&before);
    free(bytes);close(fd);return SNAP_OK;
invalid:
    free(bytes);json_free(value);close(fd);return SNAP_INVALID;
}
SnapshotResult read_snapshot(int directory,const char *name,Schema schema,Snapshot *s) {
    SnapshotResult result=read_json_snapshot(directory,name,s);
    if(result==SNAP_OK && !json_schema(s->value,schema)) { snapshot_free(s);return SNAP_INVALID; }
    return result;
}
bool snapshot_unchanged(int directory,const char *name,const Snapshot *s) {
    if(!name_ok(name) || !s->value) return false;
    struct stat st;if(fstatat(directory,name,&st,AT_SYMLINK_NOFOLLOW)<0) return false;
    struct timespec time=modified(&st);
    return S_ISREG(st.st_mode) && st.st_uid==geteuid() && st.st_dev==s->device && st.st_ino==s->inode && st.st_size==s->size && time.tv_sec==s->modified.tv_sec && time.tv_nsec==s->modified.tv_nsec;
}
bool file_unchanged(int directory,const char *name,const FileStamp *stamp) {
    struct stat st;
    if(fstatat(directory,name,&st,AT_SYMLINK_NOFOLLOW)<0) return !stamp->present && errno==ENOENT;
    struct timespec time=modified(&st);
    return stamp->present && S_ISREG(st.st_mode) && st.st_uid==geteuid() && st.st_dev==stamp->device && st.st_ino==stamp->inode &&
        st.st_size==stamp->size && time.tv_sec==stamp->modified.tv_sec && time.tv_nsec==stamp->modified.tv_nsec;
}
bool permission_hook_clear(int directory,const char *name,FileStamp *stamp) {
    memset(stamp,0,sizeof *stamp);if(!name_ok(name)) return false;
    int fd=openat(directory,name,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK);
    if(fd<0) return errno==ENOENT;
    struct stat before,after;unsigned char *bytes=NULL;bool clear=false;
    if(fstat(fd,&before)<0 || !S_ISREG(before.st_mode) || geteuid()!=before.st_uid || before.st_size<0 || before.st_size>16*1024*1024) goto done;
    size_t length=(size_t)before.st_size,got=0;bytes=malloc(length+1);if(!bytes) goto done;
    while(got<length+1) {
        ssize_t count=read(fd,bytes+got,length+1-got);
        if(count>0) got+=(size_t)count;else if(count==0) break;else if(errno!=EINTR) goto done;
    }
    if(got!=length || fstat(fd,&after)<0 || !same_stat(&before,&after)) goto done;
    stamp->present=true;stamp->device=before.st_dev;stamp->inode=before.st_ino;stamp->size=before.st_size;stamp->modified=modified(&before);
    if(!file_unchanged(directory,name,stamp)) goto done;
    clear=true;
    for(size_t start=0;start<length;) {
        size_t end=start;while(end<length && bytes[end]!='\n') end++;
        if(end-start>JSON_LIMIT) { clear=false;break; }
        size_t trimmed=start;while(trimmed<end && (bytes[trimmed]==' ' || bytes[trimmed]=='\t' || bytes[trimmed]=='\r')) trimmed++;
        if(trimmed<end) {
            Json *event=json_parse(bytes+start,end-start);
            bool safe=json_schema(event,S_HOOK) && strcmp(json_get(event,"event")->string,"PermissionRequest");
            json_free(event);if(!safe) { clear=false;break; }
        }
        start=end+1;
    }
done:
    free(bytes);close(fd);return clear;
}
bool hook_generation(int directory,const char *name,FileStamp *stamp,uint64_t *version) {
    memset(stamp,0,sizeof *stamp);*version=UINT64_C(14695981039346656037);
    if(!name_ok(name)) return false;
    int fd=openat(directory,name,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK);
    if(fd<0) return errno==ENOENT;
    struct stat before,after;unsigned char *bytes=NULL;bool ok=false;
    if(fstat(fd,&before)<0 || !S_ISREG(before.st_mode) || geteuid()!=before.st_uid || before.st_size<0 || before.st_size>16*1024*1024) goto done;
    size_t length=(size_t)before.st_size,got=0;bytes=malloc(length+1);if(!bytes) goto done;
    while(got<length+1) {
        ssize_t count=read(fd,bytes+got,length+1-got);
        if(count>0) got+=(size_t)count;else if(count==0) break;else if(errno!=EINTR) goto done;
    }
    if(got!=length || fstat(fd,&after)<0 || !same_stat(&before,&after)) goto done;
    stamp->present=true;stamp->device=before.st_dev;stamp->inode=before.st_ino;stamp->size=before.st_size;stamp->modified=modified(&before);
    if(!file_unchanged(directory,name,stamp)) goto done;
    for(size_t start=0;start<length;) {
        size_t end=start;while(end<length && bytes[end]!='\n') end++;
        if(end-start>JSON_LIMIT) goto done;
        size_t trimmed=start;while(trimmed<end && (bytes[trimmed]==' ' || bytes[trimmed]=='\t' || bytes[trimmed]=='\r')) trimmed++;
        if(trimmed<end) {
            Json *event=json_parse(bytes+start,end-start);
            if(!json_schema(event,S_HOOK)) { json_free(event);goto done; }
            const char *kind=json_get(event,"event")->string,*at=json_get(event,"at")->string;
            if(!strcmp(kind,"PermissionRequest") || !strcmp(kind,"UserPromptSubmit")) {
                const char *fields[]={kind,at};
                for(size_t i=0;i<2;i++) {
                    for(const unsigned char *p=(const unsigned char *)fields[i];*p;p++) { *version^=*p;*version*=UINT64_C(1099511628211); }
                    *version^=255;*version*=UINT64_C(1099511628211);
                }
            }
            json_free(event);
        }
        start=end+1;
    }
    ok=true;
done:
    free(bytes);close(fd);return ok;
}
bool save_atomic(int directory,const char *name,const Json *value) {
    if(!name_ok(name)) return false;
    size_t length;unsigned char *bytes=json_emit(value,&length);if(!bytes) return false;
    static uint64_t serial;
    if(serial==SAFE_INTEGER) { free(bytes);return false; }
    char temporary[256];int count=snprintf(temporary,sizeof temporary,"%s.tmp-%ld-%llu",name,(long)getpid(),(unsigned long long)++serial);
    if(count<0 || (size_t)count>=sizeof temporary) { free(bytes);return false; }
    int fd=openat(directory,temporary,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);
    if(fd<0) { free(bytes);return false; }
    struct stat owned;bool have_inode=fstat(fd,&owned)==0,ok=have_inode;
    size_t sent=0;
    while(ok && sent<length) {
        ssize_t wrote=write(fd,bytes+sent,length-sent);
        if(wrote>0) sent+=(size_t)wrote;
        else if(wrote<0 && errno==EINTR) continue;
        else ok=false;
    }
    free(bytes);
    if(close(fd)<0) ok=false;
    if(ok && renameat(directory,temporary,directory,name)==0) return true;
    struct stat current;
    if(have_inode && fstatat(directory,temporary,&current,AT_SYMLINK_NOFOLLOW)==0 && current.st_dev==owned.st_dev && current.st_ino==owned.st_ino) unlinkat(directory,temporary,0);
    return false;
}
