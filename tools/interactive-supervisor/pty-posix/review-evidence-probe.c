/* Test-only atomic replacement after the service's successful comparison. */
#include "relay.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static const char *kind,*directory;
static bool changed;
static bool wrote_prefix;
static int evidence_clock(clockid_t id,struct timespec *time) {
    char path[4096];snprintf(path,sizeof path,"%s/native-clock.txt",directory);FILE *file=fopen(path,"r");
    unsigned long long wall=10000,mono=10000;if(file) { if(fscanf(file,"%llu %llu",&wall,&mono)!=2) wall=mono=10000;fclose(file); }
    uint64_t now=id==CLOCK_REALTIME?wall:mono;time->tv_sec=(time_t)(now/1000);time->tv_nsec=(long)(now%1000)*1000000;return 0;
}
static bool evidence_snapshot(int dir,const char *name,const Snapshot *snapshot) {
    bool ok=snapshot_unchanged(dir,name,snapshot);
    bool state=!strcmp(kind,"state-null"),target=!strcmp(name,state?"confirm-state.json":"phone-decision.json");
    bool replacement=!strcmp(kind,"state-null") || !strcmp(kind,"policy-null") || !strcmp(kind,"policy-generation") || !strcmp(kind,"proof-null") || !strcmp(kind,"request-inode");
    if(ok && target && !changed && replacement) {
        changed=true;const char *replace=state?"confirm-state.json":!strcmp(kind,"proof-null")?"phone-decision.json":!strcmp(kind,"request-inode")?"approve-request.json":"approval-state.json";
        if(!strcmp(kind,"policy-generation") || !strcmp(kind,"request-inode")) {
            Snapshot current;assert(read_json_snapshot(dir,replace,&current)==SNAP_OK);
            if(!strcmp(kind,"policy-generation")) { Json *generation=(Json *)json_get(current.value,"generation");assert(generation);generation->number++; }
            assert(save_atomic(dir,replace,current.value));snapshot_free(&current);
        } else { Json *null=json_parse((const unsigned char *)"null",4);assert(null && save_atomic(dir,replace,null));json_free(null); }
    }
    return ok;
}
static ssize_t evidence_write(int fd,const void *bytes,size_t length) {
    bool approval=!strncmp(kind,"approval-",9);
    if(approval && !wrote_prefix && length==10 && !memcmp(bytes,"\033[A",3)) {
        ssize_t count=write(fd,bytes,1);
        if(count>0) {
            wrote_prefix=true;
            if(strcmp(kind,"approval-stable")) {
                struct timespec wall,mono;evidence_clock(CLOCK_REALTIME,&wall);evidence_clock(CLOCK_MONOTONIC,&mono);
                uint64_t w=(uint64_t)wall.tv_sec*1000+(unsigned long)wall.tv_nsec/1000000;
                uint64_t m=(uint64_t)mono.tv_sec*1000+(unsigned long)mono.tv_nsec/1000000;
                if(!strcmp(kind,"approval-wall-expiry")) w+=2;
                m+=2;char path[4096];snprintf(path,sizeof path,"%s/native-clock.txt",directory);FILE *file=fopen(path,"w");assert(file);
                assert(fprintf(file,"%llu %llu",(unsigned long long)w,(unsigned long long)m)>0);assert(fclose(file)==0);
            }
        }
        return count;
    }
    return write(fd,bytes,length);
}
#define clock_gettime evidence_clock
#define snapshot_unchanged evidence_snapshot
#define write evidence_write
#define main relay_program
#include "main.c"
#undef main
#undef write
#undef snapshot_unchanged
#undef clock_gettime
int main(int argc,char **argv) {
    if(argc!=4) return 125;
    kind=argv[1];directory=argv[2];char *args[]={argv[0],argv[3],NULL};return relay_program(2,args);
}
